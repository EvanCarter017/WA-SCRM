  // ==================== V2 Native Extensions inside Original WA Desk SCRM Shell ====================
  // 100% inert when window.WA_SITE?.v2 !== true (V1 employees experience zero change).
  // When running on the V2 unified engine, keeps 100% of original V1 UI/UX intact and cleanly adds
  // native-styled Public/Rescue Pool, Global Order Center, and Customer Drawer ACL/12-Attribute card.
  let renderV2Pool = () => '';
  let renderV2Orders = () => '';
  (() => {
    const isV2 = () => Boolean(window.WA_SITE?.v2);
    const v2State = {
      pool: { loaded: false, loading: false, total: 0, items: [], priority: '', urgentOnly: false },
      orders: { loaded: false, loading: false, total: 0, items: [] },
      agents: [],
    };
    const v2Api = (path, { method = 'GET', body } = {}) =>
      fetch(path, {
        method,
        headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }).then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }), () => ({ status: 0, body: {} }));

    views.pool = '公海抢救池';
    views.orders = '全局订单';

    const baseViewIcon = viewIcon;
    viewIcon = id => (id === 'pool' ? 'UsersRound' : id === 'orders' ? 'BarChart3' : baseViewIcon(id));

    const baseMenuHTML = menuHTML;
    menuHTML = function(mobile = false) {
      let html = baseMenuHTML(mobile);
      if (!isV2()) return html;
      const v2Links = '<div class="nav-caption">V2 统一中控</div>'
        + menuLink('pool', views.pool, false, mobile)
        + menuLink('orders', views.orders, false, mobile);
      return html + v2Links;
    };

    async function loadV2Pool(force = false) {
      if (v2State.pool.loading && !force) return;
      v2State.pool.loading = true;
      const sp = new URLSearchParams({ limit: '100' });
      if (v2State.pool.priority) sp.set('priority', v2State.pool.priority);
      if (v2State.pool.urgentOnly) sp.set('urgentOnly', '1');
      const [poolRes, agRes] = await Promise.all([
        v2Api('/api/v2/pool?' + sp.toString()),
        v2State.agents.length ? Promise.resolve(null) : v2Api('/api/v2/agents'),
      ]);
      v2State.pool.loading = false;
      v2State.pool.loaded = true;
      if (poolRes.status === 200) {
        v2State.pool.total = poolRes.body.total || 0;
        v2State.pool.items = poolRes.body.items || [];
      }
      if (agRes?.status === 200) v2State.agents = agRes.body.agents || [];
      if (ui.view === 'pool') render();
    }

    async function loadV2Orders(force = false) {
      if (v2State.orders.loading && !force) return;
      v2State.orders.loading = true;
      const res = await v2Api('/api/v2/orders?limit=100');
      v2State.orders.loading = false;
      v2State.orders.loaded = true;
      if (res.status === 200) {
        v2State.orders.total = res.body.total || 0;
        v2State.orders.items = res.body.items || [];
      }
      if (ui.view === 'orders') render();
    }

    renderV2Pool = function() {
      if (!isV2()) return '<section class="fid-page"><div class="fid-panel">当前工作区未启用 V2 统一中控。</div></section>';
      if (!v2State.pool.loaded && !v2State.pool.loading) loadV2Pool(false);
      const isMgr = ['admin', 'supervisor'].includes(window.WA_SITE?.user?.role);
      const items = v2State.pool.items || [];
      const rows = items.map(c => `<tr>
        <td><strong>${esc(c.name || '未命名客户')}</strong><div class="muted" style="font-size:12px">${esc(c.primaryPhone || c.primaryEmail || c.cuid)}</div></td>
        <td>${c.tier ? `<span class="tag gold">${esc(c.tier)} 级</span>` : '<span class="muted">未评级</span>'}</td>
        <td>${c.rescuePriority ? `<span class="tag ${c.rescuePriority === 'P0' ? 'crimson' : 'peach'}">${esc(c.rescuePriority)}</span>` : esc(c.poolStatus)}${c.hasUrgentPoolActivity ? ` <span class="tag crimson">🔥 ${esc(c.urgentActivityNote || '空窗期新动态')}</span>` : ''}</td>
        <td>${esc(c.previousOwnerUserId || '—')}</td>
        <td>${esc(fidDate(c.lastActivityAt))}</td>
        <td>${isMgr
          ? fidButton('分配客服', 'v2PoolAssign', 'UserRoundPlus', 'blue slim', fidActionID(c.cuid))
          : fidButton('认领客户', 'v2PoolClaim', 'UserCheck', 'blue slim', fidActionID(c.cuid))}</td>
      </tr>`).join('');
      const filters = ['', 'P0', 'P1', 'P2'].map(p =>
        `<button type="button" class="fid-btn slim ${v2State.pool.priority === p ? 'blue' : ''}" data-action="v2PoolPriority" data-id="${esc(p)}">${p || '全部优先级'}</button>`
      ).join('');
      const mobPoolCards = items.length
        ? `<div class="mob-card-list mob-v2-pool-cards">${items.map(c => `<article class="mob-card${c.hasUrgentPoolActivity ? ' is-overdue' : ''}">
            <div class="mob-card-top">
              <div class="mob-card-title-wrap">
                <div class="mob-card-name-line"><strong>${esc(c.name || '未命名客户')}</strong>${c.tier ? `<span class="tag gold">${esc(c.tier)} 级</span>` : ''}${c.rescuePriority ? `<span class="tag ${c.rescuePriority === 'P0' ? 'crimson' : 'peach'}">${esc(c.rescuePriority)}</span>` : ''}</div>
                <small>${esc(c.primaryPhone || c.primaryEmail || c.cuid)}</small>
              </div>
              <small class="mob-card-time">${esc(fidDate(c.lastActivityAt))}</small>
            </div>
            ${c.hasUrgentPoolActivity ? `<div class="mob-card-tags"><span class="tag crimson">🔥 ${esc(c.urgentActivityNote || '空窗期新动态')}</span></div>` : ''}
            <div class="mob-card-meta"><span>原归属：${esc(c.previousOwnerUserId || '—')}</span></div>
            <div class="mob-card-actions">${isMgr
              ? fidButton('分配客服', 'v2PoolAssign', 'UserRoundPlus', 'blue slim', fidActionID(c.cuid))
              : fidButton('认领客户', 'v2PoolClaim', 'UserCheck', 'blue slim', fidActionID(c.cuid))}</div>
          </article>`).join('')}</div>`
        : `<div class="mob-card-list mob-v2-pool-cards"><div class="mob-card-empty">${icon('UsersRound')}<p>${v2State.pool.loading ? '正在加载公海抢救池…' : '当前公海与换号抢救池为空'}</p></div></div>`;
      return `<section class="fid-page"><div class="fid-panel">
        <div class="fid-row-between" style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;margin-bottom:14px">
          ${fidHead(`公海与换号抢救池（${v2State.pool.total}）`, '老号人工确认报废释放或独立站新客自动入池；空窗期新消息/新订单自动 🔥 置顶，认领后完整继承等级、公共标签与历史上下文。')}
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
            ${filters}
            <button type="button" class="fid-btn slim ${v2State.pool.urgentOnly ? 'blue' : ''}" data-action="v2PoolUrgent">🔥 仅紧急动态</button>
            ${fidButton('刷新', 'v2PoolRefresh', 'RefreshCw', 'slim')}
          </div>
        </div>
        ${mobPoolCards}
        ${fidTable('fid-v2-table', ['客户 / 联系方式', '全局等级', '抢救分级 / 空窗状态', '原归属客服', '最近活跃', '操作'], rows, v2State.pool.loading ? '正在加载公海抢救池…' : '当前公海与换号抢救池为空', true, 'UsersRound')}
      </div></section>`;
    }

    renderV2Orders = function() {
      if (!isV2()) return '<section class="fid-page"><div class="fid-panel">当前工作区未启用 V2 统一中控。</div></section>';
      if (!v2State.orders.loaded && !v2State.orders.loading) loadV2Orders(false);
      const items = v2State.orders.items || [];
      const rows = items.map(o => `<tr>
        <td><strong>${esc(o.orderNumber || o.id)}</strong><div class="muted" style="font-size:12px">${esc(o.storeDomain || '—')}</div></td>
        <td>${esc(o.customer?.name || o.cuid)} <span class="tag blue">${esc(o.customer?.waStatus || 'unknown')}</span></td>
        <td>${esc(o.orderStatus)} / <strong>${esc(o.fulfillmentStatus)}</strong></td>
        <td>${esc(o.amount ? `${o.amount} ${o.currency}` : '—')}</td>
        <td>${esc(o.mediaBuyer || '—')}</td>
      </tr>`).join('');
      const mobOrderCards = items.length
        ? `<div class="mob-card-list mob-v2-order-cards">${items.map(o => `<article class="mob-card">
            <div class="mob-card-top">
              <div class="mob-card-title-wrap">
                <div class="mob-card-name-line"><strong>${esc(o.orderNumber || o.id)}</strong><span class="tag blue">${esc(o.customer?.waStatus || 'unknown')}</span></div>
                <small>${esc(o.customer?.name || o.cuid)} · ${esc(o.storeDomain || '—')}</small>
              </div>
              <strong>${esc(o.amount ? `${o.amount} ${o.currency}` : '—')}</strong>
            </div>
            <div class="mob-card-meta"><span>${esc(o.orderStatus)} / ${esc(o.fulfillmentStatus)}</span><span>·</span><span>投手：${esc(o.mediaBuyer || '—')}</span></div>
          </article>`).join('')}</div>`
        : `<div class="mob-card-list mob-v2-order-cards"><div class="mob-card-empty">${icon('BarChart3')}<p>${v2State.orders.loading ? '正在加载全局订单…' : '全局订单中心已就绪（占位态）：待 ERP / 独立站 Webhook 接入后自动汇聚'}</p></div></div>`;
      return `<section class="fid-page"><div class="fid-panel">
        <div class="fid-row-between" style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;margin-bottom:14px">
          ${fidHead(`全局订单流转中心（${v2State.orders.total}）`, '涵盖有 WA 与无 WA 客户的全站成交单、弃单与 17TRACK 异常件；ERP 接通 POST /api/hub/events 后自动实时点亮。')}
          ${fidButton('刷新', 'v2OrdersRefresh', 'RefreshCw', 'slim')}
        </div>
        ${mobOrderCards}
        ${fidTable('fid-v2-table', ['订单号 / 独立站', '客户 / WA 状态', '交易 / 物流状态', '金额', '投放投手'], rows, v2State.orders.loading ? '正在加载全局订单…' : '全局订单中心已就绪（占位态）：待 ERP / 独立站 Webhook 接入后自动汇聚', true, 'BarChart3')}
      </div></section>`;
    }

    // V2 pages registered directly via renderV2Pool / renderV2Orders in render() pages map.

    // Native V2 enrichment card appended inside existing customer 360° profile panel (only in V2 mode)
    if (typeof profileHTML === 'function') {
      const baseProfileHTML = profileHTML;
      profileHTML = function(c, inModal) {
        const html = baseProfileHTML(c, inModal);
        if (!isV2() || !c || !String(c.id || '').startsWith('cuid_')) return html;
        const slot = c.v2RouteSlot || c.account || '自动池化分配';
        const owner = c.v2Owner || window.WA_SITE?.user?.username || '—';
        const roleLabel = c.v2Role === 'collaborator' ? '协作者' : '归属人';
        const card = `<section class="profile-section fid-v2-profile-card" style="margin-top:12px;padding-top:12px;border-top:1px solid var(--color-border)">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:8px">
            <strong style="font-size:13px">V2 统一归属与路由</strong>
            <span class="tag jade" style="font-size:11px">${esc(roleLabel)} · ${esc(slot)}</span>
          </div>
          <div class="muted" style="font-size:12px;line-height:1.6;margin-bottom:8px">
            全局主键：<code>${esc(c.id)}</code><br>
            当前归属：<strong>${esc(owner)}</strong>（转移保留全局等级/公共标签/消息，个人分组自动静默隔离）<br>
            独立站 12 项指纹：待 ERP 接入后自动点亮
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            ${fidButton('转交客户', 'v2TransferCustomer', 'Forward', 'slim', fidActionID(c.id))}
            ${fidButton('+ 协作者', 'v2AddCollaborator', 'UserRoundPlus', 'slim', fidActionID(c.id))}
          </div>
        </section>`;
        return html + card;
      };
    }

    Object.assign(fidActions, {
      v2PoolRefresh: () => loadV2Pool(true),
      v2PoolPriority: p => { v2State.pool.priority = p; loadV2Pool(true); },
      v2PoolUrgent: () => { v2State.pool.urgentOnly = !v2State.pool.urgentOnly; loadV2Pool(true); },
      v2PoolClaim: async cuid => {
        const res = await v2Api(`/api/v2/customers/${encodeURIComponent(cuid)}/claim`, { method: 'POST', body: {} });
        if (res.status === 200) {
          toast('认领成功！客户已归属至您的名下（完整保留等级与历史记录）。');
          await window.WA_SITE?.syncNow?.();
          await loadV2Pool(true);
          navigate('inbox', 'push', { customerId: cuid });
        } else {
          toast('认领失败：' + (res.body?.error === 'already-assigned' ? '已被同事抢先认领' : (res.body?.error || res.status)));
        }
      },
      v2PoolAssign: async cuid => {
        const agents = v2State.agents.filter(a => a.role === 'agent').map(a => a.username);
        const target = prompt(`请输入要分配的客服账号名（可选：${agents.join(', ')}）：`, agents[0] || '');
        if (!target || !target.trim()) return;
        const res = await v2Api(`/api/v2/customers/${encodeURIComponent(cuid)}/assign`, { method: 'POST', body: { targetUserId: target.trim() } });
        if (res.status === 200) {
          toast(`已分配给 ${target.trim()}`);
          await window.WA_SITE?.syncNow?.();
          await loadV2Pool(true);
        } else {
          toast('分配失败：' + (res.body?.error || res.status));
        }
      },
      v2OrdersRefresh: () => loadV2Orders(true),
      v2TransferCustomer: async cuid => {
        const agRes = await v2Api('/api/v2/agents');
        const agents = (agRes.body?.agents || []).filter(a => a.role === 'agent').map(a => a.username);
        const target = prompt(`输入接收归属权的客服账号名（可选：${agents.join(', ')}）：\n全局等级/公共标签/消息将永久保留，您的个人分组将静默隔离。`, agents[0] || '');
        if (!target || !target.trim()) return;
        const res = await v2Api(`/api/v2/customers/${encodeURIComponent(cuid)}/transfer`, { method: 'POST', body: { toUserId: target.trim() } });
        if (res.status === 200) {
          toast(`已将客户转交给 ${target.trim()}`);
          await window.WA_SITE?.syncNow?.();
          render();
        } else {
          toast('转交失败：' + (res.body?.error || res.status));
        }
      },
      v2AddCollaborator: async cuid => {
        const agRes = await v2Api('/api/v2/agents');
        const agents = (agRes.body?.agents || []).map(a => a.username);
        const target = prompt(`输入协作者账号名（可选：${agents.join(', ')}）：`, agents[0] || '');
        if (!target || !target.trim()) return;
        const res = await v2Api(`/api/v2/customers/${encodeURIComponent(cuid)}/collaborators`, { method: 'POST', body: { userId: target.trim() } });
        if (res.status === 200) {
          toast(`已授予 ${target.trim()} 协作权限`);
          await window.WA_SITE?.syncNow?.();
          render();
        } else {
          toast('授权失败：' + (res.body?.error || res.status));
        }
      },
    });
  })();
