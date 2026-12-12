(() => {
  'use strict';

  /**
   * WA-SCRM V3 Governance & Wave M1 Shadow-Sync UI.
   * Natively integrated into `#master/admin` (.ms-admin-stack) with zero bypass modals.
   * Gracefully stays hidden when PostgreSQL V3 governance is disabled (`enabled: false`).
   */

  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const state = {
    probed: false,
    enabled: false,
    loading: false,
    syncing: false,
    activeTab: 'inherit', // 'inherit' | 'onboard'
    showParity: false,
    shadowStatus: null,
    workspaces: [],
    auditLogs: [],
    revealedTokens: {}, // workspaceUid -> rawToken
    panorama: null,
    notice: '',
    error: '',
    meWorkspaces: null,
    meProbed: false,
  };

  async function api(url, opts = {}) {
    const res = await fetch(url, {
      credentials: 'same-origin',
      headers: { ...(opts.body ? { 'Content-Type': 'application/json' } : {}), ...(opts.headers || {}) },
      ...opts,
      ...(opts.body && typeof opts.body !== 'string' ? { body: JSON.stringify(opts.body) } : {}),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(json.error || `HTTP ${res.status}`), { status: res.status, body: json });
    return json;
  }

  function fmtTime(iso) {
    if (!iso) return '尚未同步';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso).slice(0, 19).replace('T', ' ');
    return d.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function injectStyles() {
    if (document.getElementById('v3-gov-styles')) return;
    const style = document.createElement('style');
    style.id = 'v3-gov-styles';
    style.textContent = `
      .v3-gov-card {
        background:#ffffff; border:1px solid #e2e8f0; border-radius:14px; padding:18px 20px;
        box-shadow:0 1px 3px rgba(15,23,42,.05); margin-bottom:16px;
      }
      .v3-gov-hd { display:flex; align-items:flex-start; justify-content:space-between; gap:12px; margin-bottom:12px; flex-wrap:wrap; }
      .v3-gov-hd-actions { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
      .v3-gov-title { margin:0; font-size:16px; font-weight:700; color:#0f172a; display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
      .v3-gov-badge {
        display:inline-flex; align-items:center; gap:5px; font-size:11.5px; font-weight:600;
        padding:2px 9px; border-radius:999px; background:#ecfdf5; color:#047857; border:1px solid #a7f3d0;
      }
      .v3-gov-badge.is-warn { background:#fffbeb; color:#b45309; border-color:#fde68a; }
      .v3-gov-badge.is-err { background:#fef2f2; color:#b91c1c; border-color:#fecaca; }
      .v3-gov-sub { margin:4px 0 0; font-size:12.5px; color:#64748b; line-height:1.5; }
      .v3-gov-shadow-strip {
        display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap;
        padding:10px 13px; border-radius:10px; background:#f8fafc; border:1px solid #e2e8f0;
        font-size:12.5px; color:#334155; margin-bottom:14px;
      }
      .v3-gov-shadow-meta { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
      .v3-gov-dot { width:8px; height:8px; border-radius:50%; display:inline-block; background:#10b981; }
      .v3-gov-dot.is-err { background:#ef4444; }
      .v3-gov-dot.is-warn { background:#f59e0b; }
      .v3-gov-kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:10px; margin-bottom:14px; }
      .v3-gov-kpi { background:#f8fafc; border:1px solid #e2e8f0; border-radius:10px; padding:10px 12px; }
      .v3-gov-kpi small { display:block; font-size:11.5px; color:#64748b; }
      .v3-gov-kpi strong { display:block; font-size:18px; font-weight:700; color:#0f172a; margin-top:2px; font-variant-numeric:tabular-nums; }
      .v3-gov-parity-wrap { margin-bottom:14px; border:1px solid #e2e8f0; border-radius:10px; overflow-x:auto; }
      .v3-gov-table-wrap { overflow-x:auto; border:1px solid #e2e8f0; border-radius:10px; }
      .v3-gov-table { width:100%; border-collapse:collapse; font-size:12.5px; text-align:left; }
      .v3-gov-table th { background:#f8fafc; color:#475569; font-weight:600; padding:9px 11px; border-bottom:1px solid #e2e8f0; white-space:nowrap; }
      .v3-gov-table td { padding:10px 11px; border-bottom:1px solid #f1f5f9; vertical-align:top; color:#1e293b; }
      .v3-gov-table tr:last-child td { border-bottom:0; }
      .v3-gov-code { font-family:ui-monospace,SFMono-Regular,Consolas,monospace; font-size:11.5px; background:#f1f5f9; padding:2px 6px; border-radius:6px; color:#334155; white-space:nowrap; display:inline-block; margin:1px 0; }
      .v3-gov-token-box { margin-top:6px; padding:7px 9px; border-radius:8px; background:#fffbeb; border:1px solid #fde68a; display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
      .v3-gov-token-box code { font-family:ui-monospace,Consolas,monospace; font-size:11px; color:#92400e; word-break:break-all; flex:1; }
      .v3-gov-grant-pill {
        display:inline-flex; align-items:center; gap:6px; padding:3px 8px; border-radius:999px;
        font-size:11.5px; margin:2px 4px 2px 0; border:1px solid #cbd5e1; background:#f8fafc; color:#334155;
      }
      .v3-gov-grant-pill.is-inherited { background:#eff6ff; border-color:#bfdbfe; color:#1d4ed8; }
      .v3-gov-revoke-btn {
        border:0; background:#fee2e2; color:#b91c1c; font-size:11px; font-weight:600;
        padding:1px 6px; border-radius:999px; cursor:pointer;
      }
      .v3-gov-revoke-btn:hover { background:#fecaca; }
      .v3-gov-form-box {
        margin-top:16px; padding:14px 16px; border-radius:12px; background:#f8fafc; border:1px solid #dbeafe;
      }
      .v3-gov-tabs { display:flex; gap:8px; margin-bottom:12px; flex-wrap:wrap; }
      .v3-gov-tab {
        padding:6px 12px; border-radius:8px; border:1px solid #cbd5e1; background:#fff; color:#475569;
        font-size:12.5px; font-weight:600; cursor:pointer;
      }
      .v3-gov-tab.is-active { background:#2563eb; border-color:#2563eb; color:#fff; }
      .v3-gov-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(180px,1fr)); gap:10px; }
      .v3-gov-field label { display:block; font-size:11.5px; font-weight:600; color:#475569; margin-bottom:4px; }
      .v3-gov-field input {
        width:100%; box-sizing:border-box; padding:7px 10px; border-radius:8px;
        border:1px solid #cbd5e1; background:#fff; font-size:12.5px; color:#0f172a;
      }
      .v3-gov-field.full { grid-column:1 / -1; }
      .v3-gov-actions { margin-top:12px; display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
      .v3-gov-btn {
        display:inline-flex; align-items:center; gap:6px; padding:7px 13px; border-radius:8px;
        font-size:12.5px; font-weight:600; border:1px solid #cbd5e1; background:#fff; color:#1e293b; cursor:pointer;
      }
      .v3-gov-btn:hover:not(:disabled) { background:#f1f5f9; }
      .v3-gov-btn:disabled { opacity:.6; cursor:not-allowed; }
      .v3-gov-btn.primary { background:#2563eb; border-color:#2563eb; color:#fff; }
      .v3-gov-btn.primary:hover:not(:disabled) { background:#1d4ed8; }
      .v3-gov-msg { font-size:12.5px; padding:8px 12px; border-radius:8px; margin-bottom:12px; }
      .v3-gov-msg.ok { background:#ecfdf5; color:#065f46; border:1px solid #a7f3d0; }
      .v3-gov-msg.err { background:#fef2f2; color:#991b1b; border:1px solid #fecaca; }
      .v3-gov-audit { margin-top:14px; border-top:1px solid #e2e8f0; padding-top:12px; }
      .v3-gov-audit h4 { margin:0 0 8px; font-size:12.5px; font-weight:700; color:#475569; }
      .v3-gov-audit-list { display:flex; flex-direction:column; gap:5px; max-height:170px; overflow-y:auto; font-size:12px; }
      .v3-gov-audit-row { display:flex; justify-content:space-between; gap:10px; padding:5px 8px; border-radius:6px; background:#f8fafc; color:#334155; }
      .v3-agent-scope-bar {
        display:inline-flex; align-items:center; gap:6px; padding:3px 10px; border-radius:999px;
        background:#eff6ff; border:1px solid #bfdbfe; color:#1d4ed8; font-size:12px; font-weight:600;
        margin-left:8px; white-space:nowrap; max-width:340px; overflow:hidden; text-overflow:ellipsis;
      }
    `;
    document.head.appendChild(style);
  }

  async function loadMasterGovData() {
    if (state.loading) return;
    state.loading = true;
    state.error = '';
    try {
      const statusRes = await api('/api/v3/shadow/status');
      state.probed = true;
      state.shadowStatus = statusRes;
      if (!statusRes.enabled) {
        state.enabled = false;
        state.loading = false;
        removeMasterHost();
        return;
      }
      state.enabled = true;
      if (!state.workspaces.length) renderMasterHost();
      const [wsRes, audRes, panRes] = await Promise.all([
        api('/api/v3/workspaces'),
        api('/api/v3/workspaces/audit?limit=15'),
        api('/api/v3/supervisor/persons'),
      ]);
      state.workspaces = wsRes.workspaces || [];
      state.auditLogs = audRes.logs || [];
      state.panorama = panRes;
    } catch (err) {
      state.probed = true;
      if (err?.status === 401 || err?.status === 403 || err?.status === 404 || err?.status === 503) {
        state.enabled = false;
        removeMasterHost();
      } else {
        state.error = err.message || '加载失败';
      }
    } finally {
      state.loading = false;
      if (state.enabled) renderMasterHost();
    }
  }

  function removeMasterHost() {
    const existing = document.querySelector('#master .ms-admin-stack [data-v3-master-workspaces]');
    if (existing) existing.remove();
  }

  function renderMasterHost({ resetForm = false } = {}) {
    if (!state.enabled) return;
    const stack = document.querySelector('#master .ms-admin-stack');
    if (!stack) return;
    let host = stack.querySelector('[data-v3-master-workspaces]');
    if (!host) {
      host = document.createElement('section');
      host.setAttribute('data-v3-master-workspaces', '1');
      host.className = 'v3-gov-card';
      stack.prepend(host);
    }

    const activeFormId = state.activeTab === 'inherit' ? '#v3-inherit-form' : '#v3-onboard-form';
    const prevForm = !resetForm && host.querySelector(activeFormId)
      ? Object.fromEntries(new FormData(host.querySelector(activeFormId)).entries())
      : null;

    const st = state.shadowStatus || {};
    const isLiveDocs = Boolean(st.pgLiveDocs || st.mode === 'wave_m2_m3_pg_live');
    const last = st.lastSync || null;
    const parity = last?.parity || null;
    const driftCount = parity ? Number(parity.driftCount || 0) : null;
    const dotCls = !st.pgHealthy ? 'is-err' : (driftCount > 0 ? 'is-warn' : '');
    const parityBadge = !st.pgHealthy
      ? '<span class="v3-gov-badge is-err">PostgreSQL 连接异常</span>'
      : (parity
          ? (driftCount === 0
              ? '<span class="v3-gov-badge">0 漂移 · 100% 一致</span>'
              : `<span class="v3-gov-badge is-warn">检测到 ${driftCount} 项计数差异</span>`)
          : '<span class="v3-gov-badge is-warn">待执行首次影子对账</span>');

    const avatarInfo = st.avatarVault?.present
      ? `头像保险库 <b>${st.avatarVault.blobs}</b> 实体 / <b>${st.avatarVault.pointers}</b> 指针`
      : '';

    const parityRowsHtml = (parity?.checks || []).map(c => `
      <tr>
        <td>${esc(c.label)}</td>
        <td><code>${c.sqlite}</code></td>
        <td><code>${c.pg}</code></td>
        <td>${c.ok ? '<span style="color:#047857;font-weight:600">一致</span>' : '<span style="color:#b91c1c;font-weight:600">差异</span>'}</td>
      </tr>
    `).join('');

    const pan = state.panorama;
    const rowsHtml = state.workspaces.filter(w => w.slug !== 'master').map(w => {
      const revealed = state.revealedTokens[w.workspaceUid] || '';
      const storesTxt = w.stores.length
        ? w.stores.map(s => `<span class="v3-gov-code">${esc(s.storeId)} · ${esc(s.storeDomain)}</span>`).join(' ')
        : '<span style="color:#94a3b8">暂未绑定店铺</span>';
      const grantsHtml = w.grants.length
        ? w.grants.map(g => {
            const inh = g.inheritedViaToken || g.grantRole === 'inherited';
            return `<span class="v3-gov-grant-pill${inh ? ' is-inherited' : ''}">
              <span>${esc(g.userName || g.username)} (${esc(g.username)}) · ${inh ? '令牌继承' : '主空间'}</span>
              ${inh ? `<button type="button" class="v3-gov-revoke-btn" data-v3-revoke-user="${esc(g.username)}" data-v3-revoke-ws="${esc(w.workspaceUid)}">收回继承</button>` : ''}
            </span>`;
          }).join('')
        : '<span style="color:#94a3b8">无活跃授权</span>';
      return `<tr data-v3-ws-slug="${esc(w.slug)}">
        <td><strong>${esc(w.displayName)}</strong><br><span class="v3-gov-code">${esc(w.workspaceUid)}</span></td>
        <td>${storesTxt}</td>
        <td style="white-space:nowrap">客户 <b>${w.counts.customers}</b> · 订单 <b>${w.counts.orders}</b><br>邮件 <b>${w.counts.emailThreads}</b> · WA事件 <b>${w.counts.waEvents}</b></td>
        <td>${grantsHtml}</td>
        <td>
          <span class="v3-gov-code">${esc(w.tokenPrefix)}</span>
          <div style="margin-top:6px">
            <button type="button" class="v3-gov-btn" data-v3-reveal="${esc(w.workspaceUid)}">${revealed ? '重新核验令牌' : '查看静态令牌'}</button>
          </div>
          ${revealed ? `<div class="v3-gov-token-box"><code data-v3-token-val="${esc(w.slug)}">${esc(revealed)}</code><button type="button" class="v3-gov-btn" data-v3-fill-token="${esc(revealed)}">填入继承框</button></div>` : ''}
        </td>
      </tr>`;
    }).join('');

    const auditHtml = state.auditLogs.slice(0, 8).map(a =>
      `<div class="v3-gov-audit-row"><span><b>${esc(a.action)}</b> · 空间 <code>${esc(a.workspace_uid || '-')}</code>${a.target_username ? ` · 对象 <b>${esc(a.target_username)}</b>` : ''} · 操作人 ${esc(a.actor_username)}</span><span>${esc(String(a.created_at || '').slice(0, 19).replace('T', ' '))}</span></div>`
    ).join('');

    const formBodyHtml = state.activeTab === 'inherit'
      ? `<form id="v3-inherit-form">
          <div class="v3-gov-grid">
            <div class="v3-gov-field"><label>目标员工登录账号（已有账号）</label><input name="username" required placeholder="如 yang 或 guanghui"></div>
            <div class="v3-gov-field"><label>授权备注（写入审计日志）</label><input name="reason" placeholder="如 交接老空间历史客户权限"></div>
            <div class="v3-gov-field full"><label>老空间的不可变静态长哈希令牌（wstk_...）</label><input name="token" id="v3-inherit-token-input" required placeholder="点击上方「查看静态令牌」→「填入继承框」自动填入"></div>
          </div>
          <div class="v3-gov-actions">
            <button type="submit" class="v3-gov-btn primary">凭令牌授予继承权限</button>
            <span style="font-size:12px;color:#64748b">0 数据复制 · 原空间数据与新空间保持物理隔离 · 支持随时单键收回</span>
          </div>
        </form>`
      : `<form id="v3-onboard-form">
          <div class="v3-gov-grid">
            <div class="v3-gov-field"><label>新人登录账号</label><input name="username" required placeholder="如 newcomer01"></div>
            <div class="v3-gov-field"><label>新人姓名</label><input name="name" required placeholder="如 小林"></div>
            <div class="v3-gov-field"><label>初始密码</label><input name="password" required value="Newcomer123!"></div>
            <div class="v3-gov-field"><label>新人专属空间标识</label><input name="slug" required placeholder="如 newcomer01"></div>
            <div class="v3-gov-field"><label>新人独立站域名（可选）</label><input name="storeDomain" placeholder="如 newbrand.example.com"></div>
            <div class="v3-gov-field full"><label>继承老空间的静态长哈希令牌（可选，支持空格/逗号分隔多个）</label><input name="inheritTokens" id="v3-inherit-token-input" placeholder="粘贴上方「查看静态令牌」获取的 wstk_... 长哈希令牌"></div>
          </div>
          <div class="v3-gov-actions">
            <button type="submit" class="v3-gov-btn primary">${isLiveDocs ? '新建 V3 独立空间并无缝继承' : '预建 V3 独立空间并无缝继承'}</button>
            <span style="font-size:12px;color:#64748b">${isLiveDocs ? 'PostgreSQL 16 实时真源已切流：令牌继承与内核级 RLS 即时生效，零数据复制' : 'Wave M1 影子治理期：令牌与继承关系落库 PostgreSQL 16 真源，Wave M2 切流后自动生效'}</span>
          </div>
        </form>`;

    host.innerHTML = `
      <div class="v3-gov-hd">
        <div>
          <h3 class="v3-gov-title">${isLiveDocs ? 'V3 空间令牌治理与 PostgreSQL 实时真源台' : 'V3 空间令牌治理与 PostgreSQL 影子真源台'} <span class="v3-gov-badge">${isLiveDocs ? 'Wave M4A 实时真源 · 零本地子站库 · 内核级 RLS' : 'Wave M1 影子运行 · 内核级 RLS'}</span></h3>
          <p class="v3-gov-sub">${isLiveDocs ? '子站文档、OpenWA 事件流/待发队列、话术库与素材库已 100% 切流至 PostgreSQL 16 单一真源（0 本地 site-*.db / wa-*.db / scripts.db / materials.db），CRM 变更秒级同步。每个空间初始化时生成不可变 256 位静态长哈希令牌（AES-256-GCM 加密），新人凭令牌 0 复制实时继承历史聊天与 CRM 权限，随时单键收回。' : '每个子站空间在初始化时生成不可变 256 位静态长哈希令牌（AES-256-GCM 加密存库，仅主管/管理员可见）。当前线上实时读写仍由 SQLite 稳定承载，PostgreSQL 16 持续零中断影子对账。'}</p>
        </div>
        <div class="v3-gov-hd-actions">
          <button type="button" class="v3-gov-btn primary" data-v3-shadow-sync="1" ${state.syncing ? 'disabled' : ''}>${state.syncing ? '正在热快照对账…' : (isLiveDocs ? '立即全库对账' : '立即影子对账')}</button>
          <button type="button" class="v3-gov-btn" data-v3-reload="1" ${state.loading ? 'disabled' : ''}>刷新治理态</button>
        </div>
      </div>
      <div class="v3-gov-shadow-strip" data-v3-shadow-strip="1">
        <div class="v3-gov-shadow-meta">
          <span class="v3-gov-dot ${dotCls}"></span>
          <span>PostgreSQL ${esc(st.pgVersion || '16')} · <b>${isLiveDocs ? '实时真源模式（子站无状态 + 令牌继承实时生效）' : '只读影子模式（线上无切换）'}</b></span>
          ${parityBadge}
          <span>最近对账：<b>${esc(fmtTime(last?.at))}</b>${last?.durationMs ? ` (${last.durationMs}ms)` : ''}</span>
          ${avatarInfo ? `<span>${avatarInfo}</span>` : ''}
        </div>
        ${parity ? `<button type="button" class="v3-gov-btn" data-v3-toggle-parity="1">${state.showParity ? '收起对账明细' : '查看 15 项对账明细'}</button>` : ''}
      </div>
      ${state.showParity && parityRowsHtml ? `
        <div class="v3-gov-parity-wrap">
          <table class="v3-gov-table">
            <thead><tr><th>数据维度</th><th>SQLite 实时源</th><th>PostgreSQL 16 真源</th><th>对账结论</th></tr></thead>
            <tbody>${parityRowsHtml}</tbody>
          </table>
        </div>
      ` : ''}
      ${state.notice ? `<div class="v3-gov-msg ok">${esc(state.notice)}</div>` : ''}
      ${state.error ? `<div class="v3-gov-msg err">${esc(state.error)}</div>` : ''}
      ${pan ? `<div class="v3-gov-kpis">
        <div class="v3-gov-kpi"><small>全局自然人去重总客（v3_persons）</small><strong data-v3-kpi-persons>${pan.totalPersons}</strong></div>
        <div class="v3-gov-kpi"><small>物理隔离客户行（v3_scoped_customers）</small><strong data-v3-kpi-scoped>${pan.totalScoped}</strong></div>
        <div class="v3-gov-kpi"><small>跨多站重合自然人（物理隔离）</small><strong>${pan.multiWorkspaceCount}</strong></div>
        <div class="v3-gov-kpi"><small>活跃治理空间数</small><strong>${state.workspaces.filter(w => w.slug !== 'master').length}</strong></div>
      </div>` : ''}
      <div class="v3-gov-table-wrap">
        <table class="v3-gov-table">
          <thead><tr><th>空间身份 / UID</th><th>绑定独立站</th><th>真源资产统计</th><th>当前授权成员（支持多空间继承）</th><th>静态长哈希继承令牌（仅管理员）</th></tr></thead>
          <tbody>${rowsHtml || '<tr><td colspan="5" style="text-align:center;color:#64748b">正在加载 PostgreSQL 空间治理数据…</td></tr>'}</tbody>
        </table>
      </div>
      <div class="v3-gov-form-box">
        <div class="v3-gov-tabs">
          <button type="button" class="v3-gov-tab${state.activeTab === 'inherit' ? ' is-active' : ''}" data-v3-tab="inherit">给已有账号追加继承空间</button>
          <button type="button" class="v3-gov-tab${state.activeTab === 'onboard' ? ' is-active' : ''}" data-v3-tab="onboard">预建新人独立空间并继承</button>
        </div>
        ${formBodyHtml}
      </div>
      <div class="v3-gov-audit">
        <h4>不可篡改权限治理审计日志（Append-Only）</h4>
        <div class="v3-gov-audit-list">${auditHtml || '<div style="color:#94a3b8">暂无审计记录</div>'}</div>
      </div>
    `;

    if (prevForm) {
      const form = host.querySelector(activeFormId);
      if (form) {
        for (const [k, v] of Object.entries(prevForm)) {
          const inp = form.elements.namedItem(k);
          if (inp && typeof v === 'string') inp.value = v;
        }
      }
    }
  }

  let meLoading = false;
  async function mountAgentScopeBadge() {
    const top = document.querySelector('#app-shell:not([hidden]) .topbar .header-left');
    if (!top || document.getElementById('v3-agent-scope-pill') || meLoading || state.meProbed) return;
    meLoading = true;
    try {
      const res = await api('/api/v3/me/workspaces');
      state.meProbed = true;
      state.meWorkspaces = res.enabled ? (res.workspaces || []) : [];
    } catch {
      state.meProbed = true;
      state.meWorkspaces = [];
      meLoading = false;
      return;
    }
    meLoading = false;
    // Only surface pill in agent topbar when the agent holds inherited multi-workspace grants
    if (!Array.isArray(state.meWorkspaces) || state.meWorkspaces.length <= 1 || document.getElementById('v3-agent-scope-pill')) return;
    const pill = document.createElement('span');
    pill.id = 'v3-agent-scope-pill';
    pill.className = 'v3-agent-scope-bar';
    const labels = state.meWorkspaces.map(w => `${w.displayName}${w.isPrimary ? '' : '(继承)'}`).join(' + ');
    pill.textContent = `V3 权限空间：${labels}`;
    top.appendChild(pill);
  }

  document.addEventListener('click', async ev => {
    const tabBtn = ev.target.closest?.('[data-v3-tab]');
    if (tabBtn) {
      state.activeTab = tabBtn.dataset.v3Tab === 'onboard' ? 'onboard' : 'inherit';
      renderMasterHost();
      return;
    }
    if (ev.target.closest?.('[data-v3-toggle-parity]')) {
      state.showParity = !state.showParity;
      renderMasterHost();
      return;
    }
    if (ev.target.closest?.('[data-v3-shadow-sync]')) {
      if (state.syncing) return;
      state.syncing = true;
      state.error = '';
      renderMasterHost();
      try {
        const res = await api('/api/v3/shadow/sync', { method: 'POST', body: {} });
        const rep = res.report || {};
        const drift = Number(rep?.parity?.driftCount ?? 0);
        state.notice = drift === 0
          ? `影子对账完成（${rep.durationMs || 0}ms）：15 项核心指标 0 漂移，PG 真源与 SQLite 100% 一致。`
          : `影子对账完成（${rep.durationMs || 0}ms）：检测到 ${drift} 项计数差异，请展开对账明细核查。`;
        state.showParity = true;
        await loadMasterGovData();
      } catch (err) {
        state.error = err.message || '影子对账失败';
        renderMasterHost();
      } finally {
        state.syncing = false;
        renderMasterHost();
      }
      return;
    }
    const revealBtn = ev.target.closest?.('[data-v3-reveal]');
    if (revealBtn) {
      const uid = revealBtn.dataset.v3Reveal;
      state.error = '';
      try {
        const res = await api(`/api/v3/workspaces/${encodeURIComponent(uid)}/token`, { method: 'POST', body: {} });
        state.revealedTokens[uid] = res.token;
        state.notice = `已通过审计核验并解密空间「${res.displayName}」的不可变静态令牌。`;
        await loadMasterGovData();
      } catch (err) {
        state.error = err.message || '解密失败';
        renderMasterHost();
      }
      return;
    }
    const fillBtn = ev.target.closest?.('[data-v3-fill-token]');
    if (fillBtn) {
      const inp = document.getElementById('v3-inherit-token-input');
      if (inp) {
        const cur = inp.value.trim();
        inp.value = state.activeTab === 'onboard' && cur && !cur.includes(fillBtn.dataset.v3FillToken)
          ? `${cur}, ${fillBtn.dataset.v3FillToken}`
          : fillBtn.dataset.v3FillToken;
        inp.focus();
      }
      return;
    }
    const revokeBtn = ev.target.closest?.('[data-v3-revoke-ws]');
    if (revokeBtn) {
      state.error = '';
      try {
        await api('/api/v3/workspaces/grants/revoke', {
          method: 'POST',
          body: { username: revokeBtn.dataset.v3RevokeUser, workspaceUid: revokeBtn.dataset.v3RevokeWs, reason: 'supervisor_ui_revoke' },
        });
        state.notice = `已瞬间收回 ${revokeBtn.dataset.v3RevokeUser} 的继承权限（下一毫秒 PostgreSQL RLS 立即拦截生效）。`;
        await loadMasterGovData();
      } catch (err) {
        state.error = err.message || '收回失败';
        renderMasterHost();
      }
      return;
    }
    if (ev.target.closest?.('[data-v3-reload]')) {
      await loadMasterGovData();
    }
  });

  document.addEventListener('submit', async ev => {
    if (ev.target?.id === 'v3-inherit-form') {
      ev.preventDefault();
      const fd = new FormData(ev.target);
      state.error = '';
      try {
        const res = await api('/api/v3/workspaces/inherit', {
          method: 'POST',
          body: {
            username: fd.get('username'),
            token: fd.get('token'),
            reason: fd.get('reason') || 'supervisor_ui_inherit',
          },
        });
        state.notice = res.alreadyActive
          ? `账号 ${fd.get('username')} 已持有空间「${res.workspace?.display_name || res.workspace?.slug}」的访问权限。`
          : `已凭静态令牌将空间「${res.workspace?.display_name || res.workspace?.slug}」的继承权限授予 ${fd.get('username')}！`;
        renderMasterHost({ resetForm: true });
        await loadMasterGovData();
      } catch (err) {
        state.error = err.message || '继承授权失败';
        renderMasterHost();
      }
      return;
    }
    if (ev.target?.id !== 'v3-onboard-form') return;
    ev.preventDefault();
    const fd = new FormData(ev.target);
    state.error = '';
    try {
      const res = await api('/api/v3/workspaces/onboard', {
        method: 'POST',
        body: {
          username: fd.get('username'),
          name: fd.get('name'),
          password: fd.get('password'),
          slug: fd.get('slug'),
          storeDomain: fd.get('storeDomain'),
          inheritTokens: fd.get('inheritTokens'),
        },
      });
      const inhNames = (res.inherited || []).map(x => x.displayName).join('、');
      state.notice = `已为新人 ${res.user.name}（${res.user.username}）预建 V3 独立空间 ${res.workspaceUid}${inhNames ? `，并无缝继承：${inhNames}` : ''}！`;
      renderMasterHost({ resetForm: true });
      await loadMasterGovData();
    } catch (err) {
      state.error = err.message || '创建失败';
      renderMasterHost();
    }
  });

  injectStyles();
  const obs = new MutationObserver(() => {
    const stack = document.querySelector('#master .ms-admin-stack');
    if (stack && !stack.querySelector('[data-v3-master-workspaces]')) {
      if (state.enabled) {
        renderMasterHost();
      } else if (!state.probed && !state.loading) {
        loadMasterGovData();
      }
    }
    mountAgentScopeBadge();
  });
  obs.observe(document.documentElement, { childList: true, subtree: true });
})();
