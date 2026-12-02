// Dedicated Tech Ops Console for 'tech' (and optionally 'admin' via switcher).
// Strictly zero business PII: manages global AI capability switches/defaults/personas,
// anonymized cross-site AI usage telemetry, OpenWA engine monitor, container capacity,
// and silent deep-history backfill progress.
(() => {
  const $ = (selector, parent = document) => parent.querySelector(selector);
  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const icon = name => `<span class="icon" data-icon="${name}" aria-hidden="true"></span>`;

  const CAPS = [
    { id: 'translate.inbound', name: '会话消息自动翻译', desc: '客户发来的消息自动译为全站统一译文语言并显示在原文下方' },
    { id: 'translate.outbound', name: '发送前自动翻译', desc: '员工输入草稿按 Enter / 快捷键译为客户语言后发送' },
    { id: 'voice.transcribe', name: '语音消息转文字', desc: '自动与手动调用语音模型将客户语音消息转为文字并译文展示' },
    { id: 'reply.rewrite', name: 'AI 改写（候选气泡）', desc: '聊天框「改写」按全站人设生成 3 条差异化候选回复气泡' },
  ];
  const READ_LANGUAGES = ['中文', 'English', 'Español', 'Português', 'Français', 'Deutsch', 'Русский', 'العربية', '日本語', '한국어', 'Tiếng Việt', 'Bahasa Indonesia'];
  const TONES = [['casual', '轻松随意（口语化）'], ['friendly', '亲切专业（顾问感）']];
  const PERSONA_TEMPLATE = ['我是谁：', '我提供什么：', '产品详情与政策（具体报价请用「报价」选择）：', '优势与案例：', '沟通目标（例如：弄清需求、给出报价、约电话）：', '语气：', '需要避免的说法或承诺：', '参考回复（可选）：'].join('\n');
  const TEXT_PROVIDERS = [
    { id: 'gemini', name: 'Google Gemini（OpenAI 兼容）', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', modelHint: 'gemini-4-hydrogen' },
    { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', modelHint: 'gpt-6.2-astra' },
    { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', modelHint: 'deepseek-chat' },
    { id: 'groq', name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', modelHint: 'llama-3.3-70b-versatile' },
    { id: 'other', name: '自定义 OpenAI 兼容服务（中转 / 私有部署）', baseUrl: '', modelHint: '例如：gemini-4-hydrogen / gpt-4o-mini' },
  ];
  const VOICE_PROVIDERS_UI = [
    { id: '', name: '停用语音转写', baseUrl: '', modelHint: '' },
    { id: 'gemini', name: 'Google Gemini（原生多模态）', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', modelHint: 'gemini-3.5-transcribe' },
    { id: 'openai', name: 'OpenAI Audio', baseUrl: 'https://api.openai.com/v1', modelHint: 'gpt-4o-mini-transcribe' },
    { id: 'groq', name: 'Groq Whisper', baseUrl: 'https://api.groq.com/openai/v1', modelHint: 'whisper-large-v3-turbo' },
    { id: 'other', name: '自定义 OpenAI 兼容语音服务', baseUrl: '', modelHint: '填写上游语音模型 ID' },
  ];
  const REASONING_OPTS = [
    ['', '不发送（由模型默认）'],
    ['none', 'none（关闭思考）'],
    ['minimal', 'minimal（极低）'],
    ['low', 'low（低 · 推荐翻译）'],
    ['medium', 'medium（中）'],
    ['high', 'high（高）'],
  ];
  const LIMIT_FIELD_OPTS = [
    ['', '按服务商默认'],
    ['max_tokens', 'max_tokens'],
    ['max_completion_tokens', 'max_completion_tokens'],
  ];
  const PROVIDER_ERR_TEXT = {
    'unsupported-provider': '不支持的文本模型服务商',
    'invalid-base-url': '文本接口地址必须以 http:// 或 https:// 开头',
    'missing-address': '自定义文本服务必须填写接口地址（Base URL）',
    'missing-model': '请填写文本模型名称',
    'bad-reasoning-effort': '推理强度参数无效',
    'invalid-max-tokens': '最大输出 Token 需为 256–32768 之间的整数',
    'invalid-timeout': '超时时间需为 5000–120000 毫秒之间的整数',
    'unsupported-voice-provider': '不支持的语音服务商',
    'invalid-voice-base-url': '语音接口地址必须以 http:// 或 https:// 开头',
    'missing-voice-address': '自定义语音服务必须填写接口地址',
    'missing-voice-model': '自定义语音服务必须填写模型名称',
  };

  const state = {
    user: null,
    onBack: null,
    apiPrefix: '',
    tab: 'ai',
    navCollapsed: false,
    navMobileOpen: false,
    loading: true,
    failed: false,
    saving: false,
    data: null,
    draft: null,
    dirty: false,
    providerDraft: null,
    providerDirty: false,
    providerSaving: false,
    providerTesting: false,
    providerTestResult: null,
    showTextKey: false,
    showVoiceKey: false,
    hooksData: null,
    hooksLoading: false,
    hooksBusy: false,
    newHookToken: null,
    hookTestResult: null,
    openwaMonitor: null,
    openwaBusy: false,
    timer: null,
    active: false,
  };

  function paintIcons(root = document) {
    const pool = window.WA_ICONS || {};
    for (const el of root.querySelectorAll('[data-icon]')) {
      const nodes = pool[el.dataset.icon];
      if (!nodes) continue;
      el.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${nodes.map(([tag, attrs]) => `<${tag} ${Object.entries(attrs).map(([k, v]) => `${k}="${esc(v)}"`).join(' ')}/>`).join('')}</svg>`;
    }
  }

  async function req(url, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeout || 25000);
    try {
      const res = await fetch((state.apiPrefix || '') + url, {
        method: options.method || 'GET',
        credentials: 'same-origin',
        headers: options.body === undefined ? {} : { 'Content-Type': 'application/json' },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: controller.signal,
      });
      return { status: res.status, body: await res.json().catch(() => ({})) };
    } catch {
      return { status: 0, body: {} };
    } finally {
      clearTimeout(timer);
    }
  }

  function say(text) {
    const toast = $('#toast'), dlg = $('#dialog'), host = dlg?.open ? dlg : document.body;
    if (toast && toast.parentElement !== host) host.append(toast);
    if (!toast) return;
    toast.textContent = text;
    toast.classList.add('show');
    clearTimeout(say.timer);
    say.timer = setTimeout(() => toast.classList.remove('show'), 2800);
  }

  function copyText(text) {
    const raw = String(text ?? '');
    if (!raw) return false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(raw).catch(() => {});
        return true;
      }
    } catch {}
    try {
      const ta = document.createElement('textarea');
      ta.value = raw;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return Boolean(ok);
    } catch {
      return false;
    }
  }

  function fmtBytes(n) {
    const v = Number(n) || 0;
    if (v <= 0) return '0 B';
    if (v < 1024) return `${v} B`;
    if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
    return `${(v / (1024 * 1024)).toFixed(2)} MB`;
  }
  function fmtUptime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    if (d > 0) return `${d} 天 ${h} 小时 ${m} 分`;
    if (h > 0) return `${h} 小时 ${m} 分`;
    return `${m} 分钟`;
  }
  function fmtDate(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    const tz = window.WA_TZ?.zone?.();
    try {
      return new Intl.DateTimeFormat('zh-CN', { ...(tz ? { timeZone: tz } : {}), year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
    } catch {
      return d.toLocaleString('zh-CN', { hour12: false });
    }
  }
  function fmtNum(n) {
    return (Number(n) || 0).toLocaleString('zh-CN');
  }

  function cloneConfig(cfg) {
    const enabled = {};
    for (const c of CAPS) enabled[c.id] = cfg?.enabled?.[c.id] !== false;
    return {
      enabled,
      readLanguage: cfg?.readLanguage || '中文',
      tone: cfg?.tone || 'casual',
      business: String(cfg?.business || ''),
      sendGuard: cfg?.sendGuard !== false,
    };
  }
  function cloneProviderConfig(pc) {
    const t = pc?.text || {}, v = pc?.voice || {};
    return {
      text: {
        provider: t.provider || 'other',
        baseUrl: t.customBaseUrl ?? '',
        model: t.model || '',
        apiKey: '',
        reasoning: t.reasoning || '',
        limitField: t.limitField || '',
        maxOutputTokens: String(t.maxOutputTokens || 4096),
        timeoutMs: String(t.timeoutMs || 30000),
      },
      voice: {
        provider: v.provider || '',
        baseUrl: v.customBaseUrl || '',
        model: v.customModel || '',
        apiKey: '',
        sameKey: Boolean(v.sameKey || (!v.hasKey && t.hasKey && v.provider)),
      },
    };
  }
  function providerPayloadFromDraft() {
    const d = state.providerDraft || cloneProviderConfig(state.data?.providerConfig);
    return {
      text: {
        provider: d.text.provider,
        baseUrl: d.text.baseUrl.trim(),
        model: d.text.model.trim(),
        apiKey: d.text.apiKey.trim(),
        reasoning: d.text.reasoning,
        limitField: d.text.limitField,
        maxOutputTokens: d.text.maxOutputTokens.trim(),
        timeoutMs: d.text.timeoutMs.trim(),
      },
      voice: {
        provider: d.voice.provider,
        baseUrl: d.voice.baseUrl.trim(),
        model: d.voice.model.trim(),
        apiKey: d.voice.sameKey ? '' : d.voice.apiKey.trim(),
        sameKey: Boolean(d.voice.sameKey),
      },
    };
  }

  function showDialog(title, body, footer) {
    const box = $('#dialog');
    $('#dialog-content').innerHTML = `<div class="modal-head"><h2>${esc(title)}</h2><button type="button" class="icon-button" data-tech="close" aria-label="关闭弹窗">${icon('X')}</button></div><div class="modal-body fid-master-dialog">${body}</div><div class="modal-footer">${footer}</div>`;
    paintIcons(box);
    if (!box.open) box.showModal();
  }
  function closeDialog() {
    const dlg = $('#dialog'), toast = $('#toast');
    if (toast && toast.parentElement === dlg) document.body.append(toast);
    if (dlg.open) dlg.close();
    $('#dialog-content').innerHTML = '';
  }

  async function loadOverview({ silent = false } = {}) {
    if (!silent) { state.loading = true; state.failed = false; render(); }
    const res = await req('/api/site/tech/overview');
    if (res.status === 401) { location.reload(); return; }
    state.loading = false;
    if (res.status !== 200 || !res.body?.ai) {
      if (!silent) state.failed = true;
      render();
      return;
    }
    state.failed = false;
    state.data = res.body;
    if (!state.dirty || !state.draft) state.draft = cloneConfig(res.body.aiConfig);
    if (!state.providerDirty || !state.providerDraft) state.providerDraft = cloneProviderConfig(res.body.providerConfig);
    render();
  }

  async function saveProviderConfig({ reset = false } = {}) {
    if (state.providerSaving || !state.data) return;
    state.providerSaving = true;
    render();
    const res = await req('/api/site/tech/provider', {
      method: 'PUT',
      body: reset ? { reset: true } : providerPayloadFromDraft(),
    });
    state.providerSaving = false;
    if (res.status === 401) { location.reload(); return; }
    if (res.status !== 200 || !res.body?.providerConfig) {
      const code = res.body?.error || '';
      say(PROVIDER_ERR_TEXT[code] || (code ? `保存失败：${code}` : '保存失败，请检查参数后重试。'));
      render();
      return;
    }
    state.data.providerConfig = res.body.providerConfig;
    state.data.ai = res.body.ai || state.data.ai;
    state.providerDraft = cloneProviderConfig(res.body.providerConfig);
    state.providerDirty = false;
    state.showTextKey = false;
    state.showVoiceKey = false;
    state.providerTestResult = null;
    say(reset ? '已恢复使用服务器环境变量文件（ai.env），全站即时生效。' : '模型接口与 API Key 已保存，全站主站及所有子站已即时热生效（无需重启）。');
    render();
  }

  async function testProviderConfig() {
    if (state.providerTesting || !state.data) return;
    state.providerTesting = true;
    state.providerTestResult = null;
    render();
    const res = await req('/api/site/tech/provider/test', {
      method: 'POST',
      body: providerPayloadFromDraft(),
      timeout: 30000,
    });
    state.providerTesting = false;
    if (res.status === 401) { location.reload(); return; }
    if (res.status !== 200 || !res.body) {
      const code = res.body?.error || '';
      state.providerTestResult = { ok: false, text: { ok: false, error: PROVIDER_ERR_TEXT[code] || code || '测试请求发送失败' }, voice: { skipped: true, ok: true } };
      say(PROVIDER_ERR_TEXT[code] || '连通性测试失败，请检查填写的参数。');
      render();
      return;
    }
    state.providerTestResult = res.body;
    say(res.body.ok ? '模型接口连通性测试通过！' : '连通性测试未通过，请查看下方具体报错。');
    render();
  }

  async function loadStoreHooks({ silent = false } = {}) {
    if (!silent) { state.hooksLoading = true; render(); }
    const res = await req('/api/site/tech/store-hooks');
    state.hooksLoading = false;
    if (res.status === 401) { location.reload(); return; }
    if (res.status === 200 && res.body) state.hooksData = res.body;
    render();
  }

  async function createStoreToken(form) {
    if (state.hooksBusy) return;
    const name = form.elements.name.value.trim();
    if (!name) return say('请先填写 Token 备注名称。');
    state.hooksBusy = true;
    render();
    const res = await req('/api/site/tech/store-hooks/tokens', {
      method: 'POST',
      body: {
        name,
        boundSite: form.elements.boundSite.value,
        boundWaPhone: form.elements.boundWaPhone.value.trim(),
        defaultStore: form.elements.defaultStore.value.trim(),
      },
    });
    state.hooksBusy = false;
    if (res.status === 401) { location.reload(); return; }
    if (res.status !== 200 || !res.body?.token) {
      const errMap = { 'missing-name': '请填写 Token 名称', 'unknown-site': '所选子站不可用', 'invalid-wa-phone': '绑定员工 WhatsApp 号格式不正确（需 7–15 位含区号）' };
      say(errMap[res.body?.error] || '创建 Token 失败，请检查后重试。');
      render();
      return;
    }
    state.newHookToken = { token: res.body.token, item: res.body.item };
    say('已生成新 API Token，请立即复制保存（明文仅展示一次）。');
    await loadStoreHooks({ silent: true });
  }

  async function mutateStoreToken(id, action) {
    if (state.hooksBusy || !id) return;
    state.hooksBusy = true;
    render();
    const res = await req('/api/site/tech/store-hooks/tokens', { method: 'PUT', body: { id, action } });
    state.hooksBusy = false;
    if (res.status === 401) { location.reload(); return; }
    if (res.status !== 200) { say('操作失败，请重试。'); render(); return; }
    say(action === 'delete' ? '已删除该 Token，调用立即失效。' : action === 'enable' ? '已启用该 Token。' : '已停用该 Token。');
    await loadStoreHooks({ silent: true });
  }

  async function fireStoreHookTest(form) {
    if (state.hooksBusy) return;
    const routeMode = form.elements.testTarget.value;
    const payload = {
      event: form.elements.testEvent.value,
      store: form.elements.testStore.value.trim() || 'demo-shop.com',
      customer: {
        phone: form.elements.testPhone.value.trim(),
        name: form.elements.testName.value.trim() || '测试客户',
        email: 'test-buyer@example.com',
        note: '来自 Tech 控制台的模拟推送测试',
      },
      order: {
        number: (form.elements.testEvent.value === 'abandoned_checkout' ? 'CHK-' : 'ORD-') + Date.now().toString().slice(-6),
        amount: form.elements.testAmount.value.trim() || '168.00',
        currency: 'USD',
        checkoutUrl: form.elements.testEvent.value === 'abandoned_checkout' ? 'https://demo-shop.com/checkouts/test-recovery' : '',
        shippingAddress: 'Austin, TX 78701, US',
        items: [{ name: '热销套装 Sample Kit', sku: 'DEMO-01', variant: '标准装', qty: 1, price: form.elements.testAmount.value.trim() || '168.00' }],
      },
      skipWaCheck: Boolean(form.elements.testSkipWaCheck?.checked),
    };
    if (routeMode.startsWith('wa:')) payload.waPhone = routeMode.slice(3);
    else if (routeMode.startsWith('site:')) payload.site = routeMode.slice(5);

    state.hooksBusy = true;
    state.hookTestResult = null;
    render();
    const res = await req('/api/site/tech/store-hooks/test', { method: 'POST', body: payload });
    state.hooksBusy = false;
    if (res.status === 401) { location.reload(); return; }
    state.hookTestResult = { status: res.status, body: res.body };
    say(res.status === 200 && res.body?.ok
      ? (res.body.skipped ? `该号码未注册 WhatsApp，已自动忽略（#${res.body.seq}）` : `模拟推送已入队 → 子站 ${res.body.site}（#${res.body.seq}）`)
      : `模拟推送失败：${res.body?.error || res.status}`);
    await loadStoreHooks({ silent: true });
  }

  async function loadOpenwaMonitor(force = false) {
    if (state.openwaBusy) return;
    state.openwaBusy = true;
    renderOpenwaPillAndPop();
    if (state.tab === 'ops') render();
    const res = await req('/api/auth/openwa-monitor' + (force ? '?refresh=1' : ''), { timeout: 30000 });
    state.openwaBusy = false;
    if (res.status === 200 && res.body) {
      state.openwaMonitor = res.body;
      state.openwaLastFetchedAt = Date.now();
    }
    if (force) say(res.status === 200 && res.body?.ok ? `OpenWA 上游检查完成：最新 ${res.body.latestTag || ''}` : '暂无法直连 GitHub，已保留上次缓存状态。');
    render();
    renderOpenwaPop();
  }

  async function saveAiPatch(patch, okMsg) {
    if (state.saving || !state.data) return false;
    state.saving = true;
    render();
    const res = await req('/api/site/tech/ai-config', {
      method: 'PUT',
      body: { baseVersion: state.data.sharedVersion, ...patch },
    });
    state.saving = false;
    if (res.status === 401) { location.reload(); return false; }
    if (res.status === 409) {
      say('配置刚在别处被修改，已自动刷新最新版本。');
      state.dirty = false;
      await loadOverview({ silent: true });
      return false;
    }
    if (res.status !== 200) {
      say(res.body?.error === 'invalid-request' ? '配置参数格式有误，请检查后重试。' : '保存失败，请稍后重试。');
      render();
      return false;
    }
    state.data.sharedVersion = res.body.version;
    state.data.aiConfig = res.body.aiConfig;
    state.data.personas = res.body.personas;
    state.data.defaultPersona = res.body.defaultPersona;
    if (Object.hasOwn(patch, 'aiConfig')) {
      state.draft = cloneConfig(res.body.aiConfig);
      state.dirty = false;
    }
    say(okMsg);
    render();
    return true;
  }

  function personaModal(editing = null) {
    const isEdit = Boolean(editing);
    showDialog(isEdit ? '编辑全站通用 AI 人设' : '新增全站通用 AI 人设',
      `<form id="tech-persona-form" class="fid-master-form" novalidate>
        <input type="hidden" name="id" value="${esc(editing?.id || '')}">
        <label class="field">人设名称（最多 30 字）<input name="name" maxlength="30" required placeholder="例如：北美外贸销售顾问" value="${esc(editing?.name || '')}"></label>
        <label class="field">人设说明与口吻（最多 4000 字）<textarea name="text" rows="10" maxlength="4000" required style="height:auto;padding:10px;line-height:1.55">${esc(editing?.text || PERSONA_TEMPLATE)}</textarea></label>
        <p class="fid-master-quiet">保存后实时下发全站所有员工聊天框「AI 改写」功能，员工无需配置参数即可直接选用。</p>
      </form>`,
      `<button type="button" class="fid-btn" data-tech="close">取消</button><button type="submit" form="tech-persona-form" class="fid-btn blue">${isEdit ? '保存修改' : '添加并同步全站'}</button>`);
    $('#tech-persona-form [name="name"]')?.focus();
  }

  function providerPanelHTML() {
    const pc = state.data?.providerConfig || {};
    const pd = state.providerDraft || cloneProviderConfig(pc);
    const tPreset = TEXT_PROVIDERS.find(p => p.id === pd.text.provider) || TEXT_PROVIDERS[TEXT_PROVIDERS.length - 1];
    const vPreset = VOICE_PROVIDERS_UI.find(p => p.id === pd.voice.provider) || VOICE_PROVIDERS_UI[0];
    const voiceEnabled = Boolean(pd.voice.provider);
    const srcBadge = pc.source === 'console'
      ? '<span class="fid-master-badge is-on">后台手配生效中</span>'
      : pc.source === 'env'
        ? '<span class="fid-master-badge is-muted">服务器 ai.env</span>'
        : '<span class="fid-master-badge is-danger">未配置</span>';
    const metaText = pc.updatedAt
      ? `最近后台更新：${fmtDate(pc.updatedAt)}${pc.updatedBy ? `（${pc.updatedBy}）` : ''} · 写入 /data/ai-provider.env（0600 私有权限，全站热生效免重启）`
      : '在此直接修改服务商、接口地址、模型名与 API Key，保存后主站及全部员工子站即刻热生效，无需重启容器或登录服务器。';
    const testRes = state.providerTestResult;
    let testBanner = '';
    if (testRes) {
      const tr = testRes.text || {}, vr = testRes.voice || {};
      const tLine = tr.skipped ? ''
        : tr.ok
          ? `<div class="tech-test-line is-ok"><strong>文本模型</strong>：HTTP ${tr.status || 200} · ${fmtNum(tr.ms)} ms · 译文样例 <code>${esc(tr.sample || 'OK')}</code></div>`
          : `<div class="tech-test-line is-err"><strong>文本模型</strong>：失败${tr.status ? `（HTTP ${tr.status}${tr.ms ? ` · ${fmtNum(tr.ms)} ms` : ''}）` : ''} · ${esc(tr.error || '未知错误')}</div>`;
      const vLine = vr.skipped
        ? (vr.detail ? `<div class="tech-test-line is-muted"><strong>语音转写</strong>：${esc(vr.detail)}</div>` : '')
        : vr.ok
          ? `<div class="tech-test-line is-ok"><strong>语音转写</strong>：HTTP ${vr.status || 200} · ${fmtNum(vr.ms)} ms · 连通正常</div>`
          : `<div class="tech-test-line is-err"><strong>语音转写</strong>：失败${vr.status ? `（HTTP ${vr.status}${vr.ms ? ` · ${fmtNum(vr.ms)} ms` : ''}）` : ''} · ${esc(vr.error || '未知错误')}</div>`;
      testBanner = `<div class="tech-test-banner ${testRes.ok ? 'is-ok' : 'is-err'}">${tLine}${vLine}</div>`;
    }
    const busy = state.providerSaving || state.providerTesting;

    return `<section class="fid-master-card tech-provider-card">
      <div class="ms-card-toolbar">
        <div class="ms-card-title">
          <h2>${icon('SlidersHorizontal')}模型接口与 API Key 手动配置 ${srcBadge}</h2>
          <span>${esc(metaText)}</span>
        </div>
        <div class="tech-provider-actions">
          ${pc.hasOverride && pc.hasEnvFallback ? `<button type="button" class="fid-btn slim" data-tech="resetProvider" ${busy ? 'disabled' : ''}>恢复服务器默认</button>` : ''}
          <button type="button" class="fid-btn slim" data-tech="testProvider" ${busy ? 'disabled' : ''}>${icon('Zap')}${state.providerTesting ? '测试中…' : '测试连通性'}</button>
          <button type="submit" form="tech-provider-form" class="fid-btn blue slim" ${busy ? 'disabled' : ''}>${state.providerSaving ? '保存中…' : '保存并全站热生效'}</button>
        </div>
      </div>
      <form id="tech-provider-form" class="tech-provider-form" novalidate autocomplete="off">
        <div class="tech-provider-grid">
          <div class="tech-provider-col">
            <div class="tech-provider-col-head">
              <strong>文本模型（会话翻译 / 发信翻译 / AI 改写）</strong>
              <span class="fid-master-badge ${pc.text?.configured ? 'is-on' : 'is-danger'}">${pc.text?.configured ? '已连通配置' : `异常：${esc(pc.text?.reason || '未配置')}`}</span>
            </div>
            <div class="tech-params-row">
              <label class="field">服务商预设
                <select class="fid-select" name="textProvider">
                  ${TEXT_PROVIDERS.map(p => `<option value="${esc(p.id)}" ${pd.text.provider === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
                </select>
              </label>
              <label class="field">模型名称（自由填写）
                <input class="fid-input" type="text" name="textModel" maxlength="160" spellcheck="false" value="${esc(pd.text.model)}" placeholder="${esc(tPreset.modelHint || '填写模型 ID')}">
              </label>
            </div>
            <label class="field">接口地址 Base URL ${tPreset.baseUrl ? `<small class="tech-field-hint">留空默认：${esc(tPreset.baseUrl)}</small>` : '<small class="tech-field-hint">必填，如 https://.../v1</small>'}
              <input class="fid-input" type="url" name="textBaseUrl" maxlength="300" spellcheck="false" value="${esc(pd.text.baseUrl)}" placeholder="${esc(tPreset.baseUrl || 'https://api.example.com/v1')}">
            </label>
            <label class="field">API Key ${pc.text?.hasKey ? `<small class="tech-field-hint">当前已存：<code>${esc(pc.text.keyHint)}</code>（留空保持不变）</small>` : '<small class="tech-field-hint">未配置 Key，请粘贴新 Key</small>'}
              <div class="tech-secret-wrap">
                <input class="fid-input" type="${state.showTextKey ? 'text' : 'password'}" name="textApiKey" maxlength="512" autocomplete="new-password" spellcheck="false" value="${esc(pd.text.apiKey)}" placeholder="${pc.text?.hasKey ? '留空保持当前 Key，或粘贴新 Key 覆盖' : '粘贴 API Key（如 AQ.A... / sk-...）'}">
                <button type="button" class="fid-btn slim" data-tech="toggleTextKey">${state.showTextKey ? '隐藏' : '显示'}</button>
              </div>
            </label>
            <div class="tech-params-row tech-params-row-4">
              <label class="field">推理强度
                <select class="fid-select" name="textReasoning">
                  ${REASONING_OPTS.map(([val, lbl]) => `<option value="${esc(val)}" ${pd.text.reasoning === val ? 'selected' : ''}>${esc(lbl)}</option>`).join('')}
                </select>
              </label>
              <label class="field">Token 上限字段
                <select class="fid-select" name="textLimitField">
                  ${LIMIT_FIELD_OPTS.map(([val, lbl]) => `<option value="${esc(val)}" ${pd.text.limitField === val ? 'selected' : ''}>${esc(lbl)}</option>`).join('')}
                </select>
              </label>
              <label class="field">最大输出 Token
                <input class="fid-input" type="number" name="textMaxTokens" min="256" max="32768" step="64" value="${esc(pd.text.maxOutputTokens)}" placeholder="4096">
              </label>
              <label class="field">请求超时（ms）
                <input class="fid-input" type="number" name="textTimeoutMs" min="5000" max="120000" step="1000" value="${esc(pd.text.timeoutMs)}" placeholder="30000">
              </label>
            </div>
          </div>

          <div class="tech-provider-col">
            <div class="tech-provider-col-head">
              <strong>语音转写模型（WhatsApp 语音消息转文字）</strong>
              <span class="fid-master-badge ${pc.voice?.configured ? 'is-on' : 'is-muted'}">${pc.voice?.configured ? '已配置' : (pc.voice?.provider ? `异常：${esc(pc.voice.reason || '未完成')}` : '未启用')}</span>
            </div>
            <div class="tech-params-row">
              <label class="field">语音服务商
                <select class="fid-select" name="voiceProvider">
                  ${VOICE_PROVIDERS_UI.map(p => `<option value="${esc(p.id)}" ${pd.voice.provider === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
                </select>
              </label>
              <label class="field">语音模型 ${vPreset.modelHint ? `<small class="tech-field-hint">默认：${esc(vPreset.modelHint)}</small>` : ''}
                <input class="fid-input" type="text" name="voiceModel" maxlength="160" spellcheck="false" value="${esc(pd.voice.model)}" placeholder="${esc(vPreset.modelHint || '留空使用预设默认')}" ${voiceEnabled ? '' : 'disabled'}>
              </label>
            </div>
            <label class="field">语音接口地址 Base URL ${vPreset.baseUrl ? `<small class="tech-field-hint">留空默认：${esc(vPreset.baseUrl)}</small>` : ''}
              <input class="fid-input" type="url" name="voiceBaseUrl" maxlength="300" spellcheck="false" value="${esc(pd.voice.baseUrl)}" placeholder="${esc(vPreset.baseUrl || 'https://api.example.com/v1')}" ${voiceEnabled ? '' : 'disabled'}>
            </label>
            <label class="tech-check-inline">
              <input type="checkbox" name="voiceSameKey" ${pd.voice.sameKey ? 'checked' : ''} ${voiceEnabled ? '' : 'disabled'}>
              <span>与左侧文本模型共用同一 API Key（换文本 Key 时自动同步语音转写）</span>
            </label>
            <label class="field">语音独立 API Key ${pc.voice?.hasKey && !pd.voice.sameKey ? `<small class="tech-field-hint">当前已存：<code>${esc(pc.voice.keyHint)}</code>（留空保持不变）</small>` : ''}
              <div class="tech-secret-wrap">
                <input class="fid-input" type="${state.showVoiceKey ? 'text' : 'password'}" name="voiceApiKey" maxlength="512" autocomplete="new-password" spellcheck="false" value="${esc(pd.voice.sameKey ? '' : pd.voice.apiKey)}" placeholder="${!voiceEnabled ? '已停用语音转写' : pd.voice.sameKey ? '已勾选与文本模型共用同一 Key' : (pc.voice?.hasKey ? '留空保持当前语音 Key，或粘贴新 Key' : '粘贴语音服务 API Key')}" ${!voiceEnabled || pd.voice.sameKey ? 'disabled' : ''}>
                <button type="button" class="fid-btn slim" data-tech="toggleVoiceKey" ${!voiceEnabled || pd.voice.sameKey ? 'disabled' : ''}>${state.showVoiceKey ? '隐藏' : '显示'}</button>
              </div>
            </label>
          </div>
        </div>
        ${testBanner}
      </form>
    </section>`;
  }

  function aiTabHTML() {
    if (state.loading) return '<p class="fid-master-note">正在读取系统 AI 配置…</p>';
    if (state.failed || !state.data) return '<p class="fid-master-note">暂时无法读取系统配置，请点击右上角「刷新」。</p>';
    const d = state.data, cfg = state.draft || cloneConfig(d.aiConfig);
    const textAi = d.ai?.text || {}, voiceAi = d.ai?.voice || {};
    const personas = Array.isArray(d.personas) ? d.personas : [];
    const defPersona = personas.find(p => p.id === d.defaultPersona)?.name || '未设置';
    const rate = d.usage?.recentCount ? `${Math.round((d.usage.recentOk / d.usage.recentCount) * 100)}%` : '—';
    const updatedMeta = d.aiConfig?.updatedAt ? `最近下发：${fmtDate(d.aiConfig.updatedAt)}${d.aiConfig.updatedBy ? `（${d.aiConfig.updatedBy}）` : ''}` : '当前使用系统默认全局参数（首次保存后即全站接管）';

    const capCards = CAPS.map(cap => {
      const on = cfg.enabled[cap.id] !== false;
      const tot = d.usage?.totals?.[cap.id] || { calls: 0 };
      return `<label class="tech-cap-row">
        <div class="tech-cap-info">
          <strong>${esc(cap.name)} <code>${esc(cap.id)}</code></strong>
          <small>${esc(cap.desc)} · 累计调用 ${fmtNum(tot.calls)} 次</small>
        </div>
        <span class="wa-switch-ctl">
          <input type="checkbox" data-tech-cap="${esc(cap.id)}" ${on ? 'checked' : ''} ${state.saving ? 'disabled' : ''}>
          <span class="wa-notify-track" aria-hidden="true"><span class="wa-notify-thumb"></span></span>
        </span>
      </label>`;
    }).join('');

    const personaRows = personas.map(p => {
      const isDef = p.id === d.defaultPersona;
      return `<tr>
        <td><strong>${esc(p.name)}</strong></td>
        <td class="tech-cell-wrap">${esc(String(p.text || '').slice(0, 120))}${String(p.text || '').length > 120 ? '…' : ''}</td>
        <td>${isDef ? '<span class="fid-master-badge is-on">全站默认</span>' : `<button type="button" class="link" data-tech="personaDefault" data-id="${esc(p.id)}">设为默认</button>`}</td>
        <td><div class="fid-master-acts"><button type="button" class="link" data-tech="personaEdit" data-id="${esc(p.id)}">编辑</button><button type="button" class="link danger" data-tech="personaDelete" data-id="${esc(p.id)}">删除</button></div></td>
      </tr>`;
    }).join('');

    return `<section class="ms-kpi-grid tech-kpi-4">
      <div class="ms-kpi-card${textAi.configured ? '' : ' is-danger'}">
        <span class="ms-kpi-label">文本模型接入</span>
        <strong class="ms-kpi-val tech-kpi-sm">${esc(textAi.configured ? textAi.provider : '未配置')}</strong>
        <span class="ms-kpi-sub">${esc(textAi.configured ? `${textAi.model}${textAi.reasoning ? ` · ${textAi.reasoning}` : ''}` : `原因：${textAi.reason || '未连接'}`)}</span>
      </div>
      <div class="ms-kpi-card${voiceAi.configured ? '' : ' is-warn'}">
        <span class="ms-kpi-label">语音转写服务</span>
        <strong class="ms-kpi-val tech-kpi-sm">${esc(voiceAi.configured ? voiceAi.provider : '未配置')}</strong>
        <span class="ms-kpi-sub">${esc(voiceAi.configured ? voiceAi.model : `原因：${voiceAi.reason || '未连接'}`)}</span>
      </div>
      <div class="ms-kpi-card">
        <span class="ms-kpi-label">全站累计 AI 调用</span>
        <strong class="ms-kpi-val">${fmtNum(d.usage?.totalCalls)}</strong>
        <span class="ms-kpi-sub">近期成功率 ${esc(rate)} · 缓存库 ${fmtBytes(d.runtime?.aiTranslationsDbBytes)}</span>
      </div>
      <div class="ms-kpi-card">
        <span class="ms-kpi-label">全站通用人设</span>
        <strong class="ms-kpi-val">${personas.length}</strong>
        <span class="ms-kpi-sub">默认人设：${esc(defPersona)}</span>
      </div>
    </section>

    ${providerPanelHTML()}

    <div class="tech-grid-2">
      <section class="fid-master-card">
        <div class="ms-card-toolbar">
          <div class="ms-card-title"><h2>${icon('Sparkles')}全局 AI 能力总开关</h2><span>关闭任意一项后，全部员工子站即刻停用该能力且不再产生调用</span></div>
        </div>
        <div class="tech-cap-list">
          ${capCards}
          <label class="tech-cap-row">
            <div class="tech-cap-info">
              <strong>全站默认开启「发送保护」 <code>sendGuard</code></strong>
              <small>默认拦截非客户语言草稿（第一次 Enter 先译文确认、第二次再发送）；员工仍可在聊天框旁临时切换</small>
            </div>
            <span class="wa-switch-ctl">
              <input type="checkbox" data-tech-guard="1" ${cfg.sendGuard ? 'checked' : ''} ${state.saving ? 'disabled' : ''}>
              <span class="wa-notify-track" aria-hidden="true"><span class="wa-notify-thumb"></span></span>
            </span>
          </label>
        </div>
      </section>

      <section class="fid-master-card">
        <div class="ms-card-toolbar">
          <div class="ms-card-title"><h2>${icon('Settings')}全站默认翻译参数</h2><span>统一控制所有员工子站的译文语言、回复语气与业务上下文</span></div>
        </div>
        <form id="tech-ai-params" class="tech-params-form" novalidate>
          <div class="tech-params-row">
            <label class="field">全站译文语言（支持自由输入）
              <input class="fid-input" type="text" name="readLanguage" list="tech-read-langs" maxlength="40" value="${esc(cfg.readLanguage)}" placeholder="例如：中文 / English / 繁體中文">
              <datalist id="tech-read-langs">${READ_LANGUAGES.map(lang => `<option value="${esc(lang)}"></option>`).join('')}</datalist>
            </label>
            <label class="field">出站翻译默认语气
              <select class="fid-select" name="tone">
                ${TONES.map(([val, lbl]) => `<option value="${esc(val)}" ${cfg.tone === val ? 'selected' : ''}>${esc(lbl)}</option>`).join('')}
              </select>
            </label>
          </div>
          <label class="field">全站业务背景说明（选填，最多 600 字）
            <textarea class="fid-input" name="business" rows="4" maxlength="600" style="height:auto;padding:10px;line-height:1.5" placeholder="例如：我们主营面向北美与欧洲客户的跨境产品，报价以美元计价，强调物流时效与专业售后。">${esc(cfg.business)}</textarea>
          </label>
          <div class="tech-params-foot">
            <span class="fid-master-quiet">${esc(updatedMeta)}</span>
            <button type="submit" class="fid-btn blue" ${state.saving ? 'disabled' : ''}>${state.saving ? '保存中…' : '保存并同步全站'}</button>
          </div>
        </form>
      </section>
    </div>

    <section class="fid-master-card ms-table-card">
      <div class="ms-card-toolbar">
        <div class="ms-card-title"><h2>${icon('Sparkles')}全站通用 AI 人设库</h2><span>统一维护后，所有员工子站在聊天区点击「改写」即可直接选用，无需各自维护参数</span></div>
        <button type="button" class="fid-btn blue slim" data-tech="personaAdd" ${personas.length >= 20 ? 'disabled' : ''}>${icon('Plus')}新增人设</button>
      </div>
      <div class="fid-table-scroll"><table class="fid-table fid-master-table">
        <thead><tr><th>名称</th><th>人设摘要</th><th>默认状态</th><th>操作</th></tr></thead>
        <tbody>${personaRows || '<tr><td colspan="4" class="fid-master-quiet">暂未配置全站通用人设，点击右上角「新增人设」立即添加。</td></tr>'}</tbody>
      </table></div>
    </section>`;
  }

  function usageTabHTML() {
    if (state.loading) return '<p class="fid-master-note">正在汇总全站脱敏用量…</p>';
    if (state.failed || !state.data) return '<p class="fid-master-note">暂时无法读取用量数据，请点击「刷新」。</p>';
    const u = state.data.usage || {}, cfg = state.data.aiConfig || {};
    const rate = u.recentCount ? `${Math.round((u.recentOk / u.recentCount) * 100)}%` : '—';
    const capRows = CAPS.map(c => {
      const t = u.totals?.[c.id] || { calls: 0, inputChars: 0, outputChars: 0 };
      const on = cfg.enabled?.[c.id] !== false;
      return `<tr>
        <td><strong>${esc(c.name)}</strong><br><small><code>${esc(c.id)}</code></small></td>
        <td><span class="fid-master-badge ${on ? 'is-on' : 'is-muted'}">${on ? '全局启用' : '全局停用'}</span></td>
        <td>${fmtNum(t.calls)}</td>
        <td>${fmtNum(t.inputChars)}</td>
        <td>${fmtNum(t.outputChars)}</td>
      </tr>`;
    }).join('');
    const siteRows = (u.bySite || []).map(s => `<tr>
      <td><strong><code>${esc(s.siteId)}</code></strong>${s.disabled ? ' <span class="fid-master-badge is-muted">已封存</span>' : ''}</td>
      <td>${fmtNum(s.calls)}</td>
      <td>${fmtNum(s.byCapability?.['translate.inbound']?.calls)}</td>
      <td>${fmtNum(s.byCapability?.['translate.outbound']?.calls)}</td>
      <td>${fmtNum(s.byCapability?.['voice.transcribe']?.calls)}</td>
      <td>${fmtNum(s.byCapability?.['reply.rewrite']?.calls)}</td>
      <td>${fmtNum(s.inputChars)} / ${fmtNum(s.outputChars)}</td>
    </tr>`).join('');

    return `<section class="ms-kpi-grid tech-kpi-4">
      <div class="ms-kpi-card"><span class="ms-kpi-label">累计总调用</span><strong class="ms-kpi-val">${fmtNum(u.totalCalls)}</strong><span class="ms-kpi-sub">覆盖 ${(u.bySite || []).length} 个子站</span></div>
      <div class="ms-kpi-card"><span class="ms-kpi-label">累计输入字符</span><strong class="ms-kpi-val">${fmtNum(u.totalInputChars)}</strong><span class="ms-kpi-sub">跨全部 AI 能力</span></div>
      <div class="ms-kpi-card"><span class="ms-kpi-label">累计输出字符</span><strong class="ms-kpi-val">${fmtNum(u.totalOutputChars)}</strong><span class="ms-kpi-sub">不含命中缓存复用的译文</span></div>
      <div class="ms-kpi-card"><span class="ms-kpi-label">近期调用成功率</span><strong class="ms-kpi-val">${esc(rate)}</strong><span class="ms-kpi-sub">样本 ${fmtNum(u.recentCount)} 条 · 翻译缓存 ${fmtBytes(state.data.runtime?.aiTranslationsDbBytes)}</span></div>
    </section>
    <section class="fid-master-card ms-table-card">
      <div class="ms-card-toolbar"><div class="ms-card-title"><h2>${icon('Sparkles')}按能力累计用量</h2><span>仅汇总脱敏计数，不采集任何客户身份与聊天正文</span></div></div>
      <div class="fid-table-scroll"><table class="fid-table fid-master-table">
        <thead><tr><th>能力</th><th>全局状态</th><th>调用次数</th><th>输入字符</th><th>输出字符</th></tr></thead>
        <tbody>${capRows}</tbody>
      </table></div>
    </section>
    <section class="fid-master-card ms-table-card">
      <div class="ms-card-toolbar"><div class="ms-card-title"><h2>${icon('Server')}各子站用量分布（脱敏）</h2><span>按子站 ID 统计 AI 调用与吞吐，便于成本核算与异常排查</span></div></div>
      <div class="fid-table-scroll"><table class="fid-table fid-master-table">
        <thead><tr><th>子站 ID</th><th>总调用</th><th>收信翻译</th><th>发信翻译</th><th>语音转写</th><th>AI 改写</th><th>输入 / 输出字符</th></tr></thead>
        <tbody>${siteRows || '<tr><td colspan="7" class="fid-master-quiet">暂无子站数据</td></tr>'}</tbody>
      </table></div>
    </section>`;
  }

  // ---- Tech-only Topbar OpenWA Version & Upstream Release Tracker ----
  const safeHttpUrl = u => (typeof u === 'string' && /^https?:\/\//i.test(u.trim()) ? u.trim() : '');
  let owPopEl = null, owPopAnchor = null, owPopPinned = false, owPopHideTimer = 0, owCopied = false, owCopiedTimer = 0;
  const owEffective = m => (!m || typeof m !== 'object' ? null : (m.ok ? m : (m.stale && typeof m.stale === 'object' ? m.stale : m)));
  function owClassify(m) {
    const busy = state.openwaBusy;
    if (!m) return { tone: busy ? 'loading' : 'muted', pillState: busy ? '检查中…' : '待检测', badge: busy ? '检查中' : '未检查' };
    const eff = owEffective(m);
    if (!m.ok && !m.stale) {
      return { tone: 'muted', pillState: m.error === 'github-rate-limited' ? 'GitHub 限流' : '检测失败', badge: m.error === 'github-rate-limited' ? 'GitHub 限流' : '暂无法连 GitHub' };
    }
    const st = eff?.status || '', latestTag = eff?.latestTag || '', behind = Number(eff?.releasesBehind) || 0;
    if (st === 'up-to-date' || behind === 0) return { tone: 'ok', pillState: '已是最新', badge: '已是最新' };
    if (st === 'upstream-native') return { tone: 'info', pillState: latestTag ? `新版 ${latestTag}` : '有新版', badge: '上游疑似原生支持' };
    if (st === 'update-low-risk') return { tone: 'info', pillState: latestTag ? `新版 ${latestTag}` : '有新版', badge: '有新版 · 低风险' };
    return { tone: 'warn', pillState: latestTag ? `新版 ${latestTag}` : '有新版', badge: '有新版 · 需适配补丁' };
  }
  function openwaTopbarPillHTML() {
    const m = state.openwaMonitor, cls = owClassify(m), eff = owEffective(m);
    const pinnedTag = eff?.pinnedTag || (eff?.pinnedVersion ? `v${eff.pinnedVersion}` : '');
    const stateText = state.openwaBusy && m ? '检查中…' : cls.pillState;
    const toneClass = state.openwaBusy && !m ? 'is-loading' : `is-${cls.tone}`;
    const openNow = Boolean(owPopEl && !owPopEl.hidden);
    const titleText = eff?.summary || '查看当前 OpenWA 基线版本与上游更新';
    return `<div class="wa-openwa-tracker" data-wa-openwa-host="tech">
      <button type="button" class="wa-openwa-pill ${toneClass}${openNow ? ' is-open' : ''}" data-tech-openwa-btn aria-haspopup="true" aria-expanded="${openNow}" title="${esc(titleText)}">
        <i class="wa-ow-dot" aria-hidden="true"></i>
        <span class="wa-ow-label">OpenWA</span>
        ${pinnedTag ? `<strong class="wa-ow-ver">${esc(pinnedTag)}</strong>` : ''}
        <span class="wa-ow-state">${esc(stateText)}</span>
        <svg class="wa-ow-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>
      </button>
    </div>`;
  }
  function renderOpenwaPop() {
    if (!owPopEl || owPopEl.hidden) return;
    const m = state.openwaMonitor, eff = owEffective(m), cls = owClassify(m), busy = state.openwaBusy;
    const pinnedTag = eff?.pinnedTag || (eff?.pinnedVersion ? `v${eff.pinnedVersion}` : '—');
    const latestTag = eff?.latestTag || (eff?.latestVersion ? `v${eff.latestVersion}` : '—');
    const behind = Number(eff?.releasesBehind) || 0;
    const patchText = eff?.isPatchedImage ? `CTWA 补丁 (${eff.patchVersion || 'ctwa-referral-v1'})` : '官方原版镜像';
    const pubDate = eff?.latestPublishedAt ? String(eff.latestPublishedAt).slice(0, 10) : '';
    const latestSub = !eff?.latestTag
      ? (busy ? '正在查询 GitHub Release…' : '暂无上游版本数据')
      : behind > 0 ? `${pubDate ? `${pubDate} · ` : ''}落后 ${behind} 个版本` : `${pubDate ? `${pubDate} · ` : ''}与当前一致`;
    const rightMeta = (eff?.repo || 'rmyndharis/OpenWA') + (eff?.bump && eff.bump !== 'same' && eff.bump !== 'unknown' ? ` · ${eff.bump}` : '');
    const rightTone = !eff?.latestTag ? '' : behind > 0 ? (cls.tone === 'warn' ? 'is-warn' : 'is-info') : 'is-ok';
    const summaryText = !m
      ? '正在从 GitHub 查询 OpenWA 最新正式版本…'
      : m.ok ? (m.summary || '已完成检查。')
        : m.stale ? `本次直连 GitHub 失败（${m.error || 'network'}），以下展示最近一次缓存结果：${m.stale.summary || ''}`
          : (m.error === 'github-rate-limited' ? 'GitHub API 触发临时限流，请稍后再点击「立即检查」。' : '当前服务器暂时无法直连 GitHub API，请稍后再点击「立即检查」。');
    const signals = Array.isArray(eff?.breakingSignals) ? eff.breakingSignals.filter(Boolean) : [];
    const watched = Array.isArray(eff?.touchedWatched) ? eff.touchedWatched.filter(Boolean) : [];
    const signalsHtml = signals.length ? `<div class="wa-ow-signals">${signals.map(s => `<span class="wa-ow-signal">${esc(s)}</span>`).join('')}</div>` : '';
    const watchedHtml = watched.length ? `<div class="wa-ow-watched">涉及补丁依赖文件改动：${watched.map(f => `<code>${esc(f)}</code>`).join(' ')}</div>` : '';
    const releaseUrl = safeHttpUrl(eff?.latestUrl || eff?.repoUrl);
    const hasPrompt = Boolean(eff?.aiPrompt);
    owPopEl.innerHTML =
      `<div class="wa-ow-pop-head">` +
        `<div class="wa-ow-pop-title"><span>OpenWA 版本追踪</span><span class="wa-ow-pop-badge is-${cls.tone}">${esc(cls.badge)}</span></div>` +
        `<button type="button" class="wa-ow-refresh${busy ? ' is-busy' : ''}" data-tech="openwaCheck" ${busy ? 'disabled' : ''}>` +
          `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>` +
          `<span>${busy ? '检查中…' : '立即检查'}</span>` +
        `</button>` +
      `</div>` +
      `<div class="wa-ow-pop-grid">` +
        `<div class="wa-ow-card"><span class="wa-ow-card-k">当前系统基线</span><strong class="wa-ow-card-v">${esc(pinnedTag)}</strong><span class="wa-ow-card-sub" title="${esc(patchText)}">${esc(patchText)}</span>${eff?.configuredImage ? `<span class="wa-ow-card-code" title="${esc(eff.configuredImage)}">${esc(eff.configuredImage)}</span>` : ''}</div>` +
        `<div class="wa-ow-card ${rightTone}"><span class="wa-ow-card-k">上游最新版本</span><strong class="wa-ow-card-v">${esc(latestTag)}</strong><span class="wa-ow-card-sub" title="${esc(latestSub)}">${esc(latestSub)}</span><span class="wa-ow-card-code" title="${esc(rightMeta)}">${esc(rightMeta)}</span></div>` +
      `</div>` +
      `<div class="wa-ow-pop-summary is-${cls.tone}">${esc(summaryText)}${signalsHtml}${watchedHtml}</div>` +
      `<div class="wa-ow-pop-foot">` +
        `<span class="wa-ow-checked">上次检查：${esc(fmtDate(m?.checkedAt))}${m?.cached ? '（缓存）' : ''}</span>` +
        `<div class="wa-ow-actions">` +
          (state.tab !== 'ops' ? `<button type="button" class="wa-ow-act" data-tech="openwaGotoOps">引擎运维</button>` : '') +
          (releaseUrl ? `<a class="wa-ow-act" href="${esc(releaseUrl)}" target="_blank" rel="noopener noreferrer">查看 Release</a>` : '') +
          (hasPrompt ? `<button type="button" class="wa-ow-act is-primary" data-tech="openwaCopyPrompt">${owCopied ? '已复制' : '复制升级指令'}</button>` : '') +
        `</div>` +
      `</div>`;
    if (owPopAnchor) positionOpenwaPop(owPopAnchor);
  }
  function renderOpenwaPillAndPop() {
    const host = $('[data-wa-openwa-host="tech"]');
    if (host) host.outerHTML = openwaTopbarPillHTML();
    renderOpenwaPop();
  }
  function positionOpenwaPop(anchor) {
    if (!owPopEl || !anchor || !anchor.isConnected) return;
    const rect = anchor.getBoundingClientRect();
    owPopEl.style.top = `${Math.round(rect.bottom + 6)}px`;
    const width = owPopEl.offsetWidth || 428;
    const left = Math.max(12, Math.min(window.innerWidth - width - 12, Math.round(rect.left)));
    owPopEl.style.left = `${left}px`;
  }
  function ensureOpenwaPop() {
    if (owPopEl) return owPopEl;
    owPopEl = document.createElement('div');
    owPopEl.id = 'wa-openwa-pop';
    owPopEl.className = 'wa-openwa-pop';
    owPopEl.setAttribute('role', 'region');
    owPopEl.setAttribute('aria-label', 'OpenWA 版本追踪详情');
    owPopEl.hidden = true;
    owPopEl.addEventListener('pointerenter', () => { clearTimeout(owPopHideTimer); });
    owPopEl.addEventListener('pointerleave', () => { if (!owPopPinned) scheduleHideOpenwaPop(); });
    document.body.appendChild(owPopEl);
    return owPopEl;
  }
  function openOpenwaPop(anchor, pin = false) {
    clearTimeout(owPopHideTimer);
    const box = ensureOpenwaPop();
    owPopAnchor = anchor;
    if (pin) owPopPinned = true;
    box.hidden = false;
    renderOpenwaPop();
    positionOpenwaPop(anchor);
    const btn = $('[data-tech-openwa-btn]');
    if (btn) { btn.classList.add('is-open'); btn.setAttribute('aria-expanded', 'true'); }
    if (!state.openwaMonitor && !state.openwaBusy) loadOpenwaMonitor(false);
  }
  function closeOpenwaPop() {
    clearTimeout(owPopHideTimer);
    owPopPinned = false;
    owPopAnchor = null;
    if (owPopEl) owPopEl.hidden = true;
    const btn = $('[data-tech-openwa-btn]');
    if (btn) { btn.classList.remove('is-open'); btn.setAttribute('aria-expanded', 'false'); }
  }
  function scheduleHideOpenwaPop() {
    clearTimeout(owPopHideTimer);
    owPopHideTimer = setTimeout(() => { if (!owPopPinned) closeOpenwaPop(); }, 180);
  }

  function openwaMonitorHTML() {
    const m = state.openwaMonitor, busy = state.openwaBusy;
    if (!m) {
      return `<section class="fid-master-openwa-card"><div class="fid-master-openwa-head"><div><h2>${icon('ShieldCheck')}OpenWA 网关补丁与上游监控</h2><p>正在检查上游 <code>rmyndharis/OpenWA</code> 最新发布版与补丁兼容性…</p></div><button type="button" class="fid-btn slim" data-tech="openwaCheck" ${busy ? 'disabled' : ''}>${icon('RefreshCw')}${busy ? '检查中…' : '立即检查'}</button></div></section>`;
    }
    const eff = owEffective(m);
    const badgeMap = {
      'up-to-date': ['已是最新', 'on'],
      'update-low-risk': ['有新版 · 低风险', 'warn'],
      'upstream-native': ['上游可能已原生支持', 'on'],
      'update-needs-repatch': ['需 AI 适配新补丁', 'danger'],
    };
    const [badgeText, badgeTone] = !m.ok ? [m.error === 'github-rate-limited' ? 'GitHub 限流' : '暂无法连 GitHub', 'muted'] : (badgeMap[m.status] || ['已检查', 'muted']);
    const watchedHtml = Array.isArray(eff.touchedWatched) && eff.touchedWatched.length
      ? `<div class="fid-master-openwa-alert">${icon('TriangleAlert')}<span>补丁敏感文件发生变更：<code>${esc(eff.touchedWatched.join('、'))}</code></span></div>` : '';
    const signals = Array.isArray(eff.breakingSignals) ? eff.breakingSignals.filter(Boolean) : [];
    const signalsHtml = signals.length
      ? `<div class="wa-ow-signals" style="margin-top:8px">${signals.map(s => `<span class="wa-ow-signal">${esc(s)}</span>`).join('')}</div>` : '';
    const notesHtml = eff.latestNotes
      ? `<details class="tech-ow-notes"><summary>展开上游更新摘要（${esc(eff.latestTag || '最新')}）</summary><pre>${esc(eff.latestNotes)}</pre></details>` : '';
    const promptBtn = eff.aiPrompt ? `<button type="button" class="fid-btn blue slim" data-tech="openwaCopyPrompt">${icon('Copy')}复制 AI 重做补丁指令</button>` : '';
    const relLink = safeHttpUrl(eff.latestUrl) ? `<a class="fid-btn slim" href="${esc(safeHttpUrl(eff.latestUrl))}" target="_blank" rel="noopener noreferrer">查看 Release</a>` : '';
    return `<section class="fid-master-openwa-card is-${badgeTone}">
      <div class="fid-master-openwa-head">
        <div>
          <h2>${icon('ShieldCheck')}OpenWA 网关补丁与上游监控 <span class="fid-master-badge is-${badgeTone}"><span class="fid-master-dot ${badgeTone === 'on' ? 'on' : badgeTone === 'danger' ? 'danger' : 'warn'}"></span>${esc(badgeText)}</span></h2>
          <p>${esc(m.ok ? m.summary : '当前服务器暂时无法直连 GitHub API，可稍后点击「立即检查」。')}</p>
        </div>
        <div class="fid-master-openwa-btns">${promptBtn}${relLink}<button type="button" class="fid-btn slim" data-tech="openwaCheck" ${busy ? 'disabled' : ''}>${icon('RefreshCw')}${busy ? '检查中…' : '立即检查'}</button></div>
      </div>
      ${watchedHtml}
      ${signalsHtml}
      <div class="fid-master-openwa-meta">
        <span>当前基线：<strong>${esc(m.pinnedTag || 'v0.33.0')}</strong></span>
        <span>补丁版本：<code>${esc(m.patchVersion || 'ctwa-referral-v1')}</code></span>
        <span>配置镜像：<code>${esc(m.configuredImage || 'wa-scrm-openwa:0.33.0-ctwa')}</code></span>
        ${eff.latestTag ? `<span>上游最新：<strong>${esc(eff.latestTag)}</strong>${eff.latestPublishedAt ? `（${esc(String(eff.latestPublishedAt).slice(0, 10))}）` : ''}</span>` : ''}
        <span>上次检查：${esc(fmtDate(m.checkedAt))}${m.cached ? '（缓存）' : ''}</span>
      </div>
      ${notesHtml}
    </section>`;
  }

  function techRingSVG(pct, color, label, subLabel = '') {
    const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
    const r = 26, circ = 2 * Math.PI * r;
    const offset = (circ * (1 - clamped / 100)).toFixed(2);
    const txtHtml = subLabel
      ? `<text class="tech-ring-txt" x="32" y="27" text-anchor="middle" dominant-baseline="central">${esc(label)}</text>
      <text class="tech-ring-sub" x="32" y="41" text-anchor="middle" dominant-baseline="central">${esc(subLabel)}</text>`
      : `<text class="tech-ring-txt" x="32" y="32" text-anchor="middle" dominant-baseline="central">${esc(label)}</text>`;
    return `<svg class="tech-viz-ring" viewBox="0 0 64 64" width="72" height="72" aria-hidden="true">
      <circle class="tech-ring-bg" cx="32" cy="32" r="${r}" fill="none" stroke-width="5.5"/>
      <circle class="tech-ring-fg" cx="32" cy="32" r="${r}" fill="none" stroke="${color}" stroke-width="5.5" stroke-linecap="round" stroke-dasharray="${circ.toFixed(2)}" stroke-dashoffset="${offset}" transform="rotate(-90 32 32)"/>
      ${txtHtml}
    </svg>`;
  }
  function fmtGb(mb) {
    const v = Math.max(0, Number(mb) || 0);
    if (v >= 1024) return `${(v / 1024).toFixed(1)} GB`;
    return `${Math.round(v)} MB`;
  }

  function opsTabHTML() {
    if (state.loading) return '<p class="fid-master-note">正在读取引擎与子站运行态…</p>';
    if (state.failed || !state.data) return '<p class="fid-master-note">暂时无法读取运维数据，请点击「刷新」。</p>';
    const ops = state.data.ops || {}, room = ops.room, sites = Array.isArray(ops.sites) ? ops.sites : [];
    const totalChats = sites.reduce((s, x) => s + (x.totalChats || 0), 0);
    const totalDeep = sites.reduce((s, x) => s + (x.deepSyncedChats || 0), 0);
    const totalSeen = sites.reduce((s, x) => s + (x.seenMessages || 0), 0);
    const totalSiteDb = sites.reduce((s, x) => s + (x.siteDbBytes || 0), 0);
    const totalWaDb = sites.reduce((s, x) => s + (x.waDbBytes || 0), 0);
    const totalDbBytes = totalSiteDb + totalWaDb;
    const waOnline = sites.filter(x => x.waStatus === 'online' || x.waStatus === 'partial').length;
    const totalAccs = sites.reduce((s, x) => s + (x.accountCount || 0), 0);
    const onlineAccs = sites.reduce((s, x) => s + (x.onlineAccounts ?? (x.waStatus === 'online' ? (x.accountCount || 0) : 0)), 0);
    const hasReconnect = sites.some(x => x.waStatus === 'reconnect');
    const hasPartial = sites.some(x => x.waStatus === 'partial' || x.waStatus === 'scan');
    const wsBadge = ws => {
      if (!ws) return '<span class="fid-master-badge is-muted">手动部署</span>';
      const map = { ready: ['运行中', 'on'], starting: ['启动中', 'warn'], stopping: ['停止中', 'warn'], stopped: ['已停机', 'muted'], failed: ['异常', 'danger'], missing: ['未创建', 'muted'] };
      const [txt, tone] = map[ws] || [ws, 'muted'];
      return `<span class="fid-master-badge is-${tone}">${esc(txt)}</span>`;
    };
    const waBadge = s => {
      const map = { online: ['在线', 'on'], partial: [`部分在线 (${s.onlineAccounts}/${s.accountCount})`, 'warn'], scan: ['待扫码', 'warn'], reconnect: ['待重连', 'danger'], unlinked: ['未绑定', 'muted'] };
      const [txt, tone] = map[s.waStatus] || ['未知', 'muted'];
      return `<span class="fid-master-badge is-${tone}">${esc(txt)}</span>`;
    };
    const rows = sites.map(s => {
      const pct = s.totalChats > 0 ? Math.min(100, Math.round((s.deepSyncedChats / s.totalChats) * 100)) : 100;
      const syncCell = s.totalChats > 0
        ? `<div class="tech-progress"><div class="tech-progress-bar"><span style="width:${pct}%"></span></div><small>${s.deepSyncedChats} / ${s.totalChats}（${pct}%）</small></div>`
        : '<span class="fid-master-quiet">—</span>';
      return `<tr>
        <td><strong><code>${esc(s.siteId)}</code></strong>${s.disabled ? ' <span class="fid-master-badge is-muted">已封存</span>' : ''}</td>
        <td>${wsBadge(s.workspaceState)}</td>
        <td>${waBadge(s)}</td>
        <td>${s.accountCount > 0 ? `${s.onlineAccounts ?? (s.waStatus === 'online' ? s.accountCount : 0)} / ${s.accountCount}` : '0'}</td>
        <td>${syncCell}</td>
        <td>${fmtNum(s.seenMessages)}</td>
        <td>${fmtNum(s.eventCount)}</td>
        <td>${fmtBytes(s.siteDbBytes)} / ${fmtBytes(s.waDbBytes)}</td>
      </tr>`;
    }).join('');

    // Card 1: Container Quota telemetry
    const quotaMax = room ? Math.max(1, Number(room.max) || 0) : Math.max(1, sites.length);
    const quotaUsed = room ? Math.max(0, Number(room.running) || 0) : sites.length;
    const quotaFree = room ? Math.max(0, quotaMax - quotaUsed) : 0;
    const quotaPct = room ? Math.min(100, Math.round((quotaUsed / quotaMax) * 100)) : 100;
    const quotaTone = !room ? 'is-muted' : (!room.canStart ? 'is-danger' : quotaPct >= 85 ? 'is-warn' : 'is-indigo');
    const quotaColor = quotaTone === 'is-danger' ? '#ef4444' : quotaTone === 'is-warn' ? '#f59e0b' : '#4f46e5';
    const quotaPill = !room ? ['手动部署', 'muted'] : (!room.canStart ? ['近上限', 'danger'] : [`可扩容 +${quotaFree}`, 'info']);
    const runningSites = sites.filter(s => ['ready', 'starting', 'stopping'].includes(s.workspaceState));
    const slotCount = room ? Math.min(16, quotaMax) : Math.min(16, Math.max(1, sites.length));
    const slotsHtml = room && quotaMax > 16
      ? `<div class="tech-mem-track"><span class="tech-mem-used" style="width:${quotaPct}%;background:${quotaColor}"></span></div>`
      : `<div class="tech-slot-bar">${Array.from({ length: slotCount }, (_, idx) => {
          if (idx < quotaUsed) {
            const st = runningSites[idx];
            const cls = st?.workspaceState === 'starting' ? ' is-warn' : st?.workspaceState === 'failed' ? ' is-danger' : ' is-used';
            const tip = st ? `${st.siteId} · ${st.workspaceState === 'ready' ? '运行中' : st.workspaceState}` : `已占用槽位 #${idx + 1}`;
            return `<span class="tech-slot${cls}" title="${esc(tip)}"></span>`;
          }
          return `<span class="tech-slot is-free" title="空闲配额槽位 #${idx + 1}"></span>`;
        }).join('')}</div>`;

    // Card 2: Host Memory telemetry
    const freeMb = room ? Math.max(0, Number(room.freeMb) || 0) : 0;
    const minFreeMb = room ? Math.max(0, Number(room.minFreeMb) || 0) : 0;
    const totalMb = room && Number(room.totalMb) > freeMb ? Number(room.totalMb) : 0;
    const usedMb = totalMb > 0 ? Math.max(0, totalMb - freeMb) : 0;
    const availPct = !room ? 0 : (totalMb > 0 ? Math.min(100, Math.round((freeMb / totalMb) * 100)) : Math.min(100, Math.round((freeMb / Math.max(freeMb + minFreeMb, 1)) * 100)));
    const usedPct = totalMb > 0 ? Math.max(0, Math.min(100, Math.round((usedMb / totalMb) * 100))) : 0;
    const memLimitPct = totalMb > 0 ? Math.max(6, Math.min(94, Math.round(((totalMb - minFreeMb) / totalMb) * 100))) : 86;
    const memTone = !room ? 'is-muted' : (freeMb < minFreeMb ? 'is-danger' : freeMb < minFreeMb * 2 ? 'is-warn' : 'is-sky');
    const memColor = memTone === 'is-danger' ? '#ef4444' : memTone === 'is-warn' ? '#f59e0b' : '#0284c7';
    const memPill = !room ? ['未接入', 'muted'] : (freeMb < minFreeMb ? ['低于阈值', 'danger'] : freeMb < minFreeMb * 2 ? ['偏紧', 'warn'] : ['充裕', 'on']);

    // Card 3: WhatsApp Live Online telemetry
    const waPct = totalAccs > 0 ? Math.min(100, Math.round((onlineAccs / totalAccs) * 100)) : 0;
    const waTone = totalAccs === 0 ? 'is-muted' : (onlineAccs === 0 || hasReconnect ? 'is-danger' : hasPartial || onlineAccs < totalAccs ? 'is-warn' : 'is-emerald');
    const waColor = waTone === 'is-danger' ? '#ef4444' : waTone === 'is-warn' ? '#f59e0b' : waTone === 'is-muted' ? '#94a3b8' : '#10b981';
    const waPill = totalAccs === 0 ? ['未绑定', 'muted'] : (onlineAccs === totalAccs && !hasReconnect ? ['全员在线', 'on'] : hasReconnect ? ['有待重连', 'danger'] : ['部分在线', 'warn']);
    const visibleChips = sites.slice(0, 6).map(s => {
      const chipTone = s.waStatus === 'online' ? 'is-on' : s.waStatus === 'reconnect' ? 'is-danger' : (s.waStatus === 'partial' || s.waStatus === 'scan') ? 'is-warn' : 'is-muted';
      const accTxt = s.accountCount > 0 ? `<b>${s.onlineAccounts ?? (s.waStatus === 'online' ? s.accountCount : 0)}/${s.accountCount}</b>` : '';
      const tip = `${s.siteId}: ${s.waStatus === 'online' ? '在线' : s.waStatus === 'partial' ? '部分在线' : s.waStatus === 'reconnect' ? '待重连' : s.waStatus === 'scan' ? '待扫码' : '未绑定'}`;
      return `<span class="tech-site-chip ${chipTone}" title="${esc(tip)}"><i class="tech-dot"></i><code>${esc(s.siteId)}</code>${accTxt}</span>`;
    }).join('') + (sites.length > 6 ? `<span class="tech-site-chip is-muted">+${sites.length - 6}</span>` : '');

    // Card 4: Silent Full History Backfill telemetry
    const syncPct = totalChats > 0 ? Math.min(100, Math.round((totalDeep / totalChats) * 100)) : 100;
    const syncTone = totalChats === 0 ? 'is-muted' : (syncPct >= 100 ? 'is-teal' : 'is-sky');
    const syncColor = syncTone === 'is-teal' ? '#0d9488' : syncTone === 'is-sky' ? '#0284c7' : '#94a3b8';
    const syncPill = totalChats === 0 ? ['待同步', 'muted'] : (syncPct >= 100 ? ['已全部同步', 'on'] : ['回填中', 'info']);
    const activeChatSites = sites.filter(s => (s.totalChats || 0) > 0).sort((a, b) => (b.totalChats || 0) - (a.totalChats || 0));
    const maxSiteChats = activeChatSites[0]?.totalChats || 1;
    const miniBarsHtml = activeChatSites.length
      ? activeChatSites.slice(0, 3).map(s => {
          const sharePct = Math.max(10, Math.round((s.totalChats / maxSiteChats) * 100));
          const donePct = s.totalChats > 0 ? Math.min(100, Math.round((s.deepSyncedChats / s.totalChats) * 100)) : 100;
          return `<div class="tech-mini-row" title="${esc(`${s.siteId}: 已回填 ${s.deepSyncedChats} / ${s.totalChats} 个会话（${donePct}%）`)}">
            <code>${esc(s.siteId)}</code>
            <div class="tech-mini-track"><span style="width:${sharePct}%"><i style="width:${donePct}%"></i></span></div>
            <small>${fmtNum(s.totalChats)}</small>
          </div>`;
        }).join('')
      : '<div class="tech-viz-empty">尚无已同步会话记录</div>';

    return `<section class="tech-viz-grid" aria-label="运维关键指标可视化">
      <article class="tech-viz-card ${quotaTone}">
        <div class="tech-viz-head">
          <span class="tech-viz-title">${icon('Server')}子站容器配额</span>
          <span class="tech-viz-pill is-${quotaPill[1]}">${esc(quotaPill[0])}</span>
        </div>
        <div class="tech-viz-body">
          <div class="tech-viz-num">
            <div class="tech-viz-val-row"><strong>${quotaUsed}</strong><small>${room ? `/ ${quotaMax} 槽位` : '个子站'}</small></div>
            <span class="tech-viz-sub">${room ? (room.canStart ? `空闲 ${quotaFree} 槽，支持直接扩容` : '配额或内存已近上限') : '未接入自动编排器'}</span>
          </div>
          ${techRingSVG(quotaPct, quotaColor, `${quotaPct}%`, '占用')}
        </div>
        <div class="tech-viz-foot">
          ${slotsHtml}
          <div class="tech-viz-legend"><span>运行中 ${quotaUsed}</span><span>${room ? `空闲 ${quotaFree} / 上限 ${quotaMax}` : `总计 ${sites.length}`}</span></div>
        </div>
      </article>

      <article class="tech-viz-card ${memTone}">
        <div class="tech-viz-head">
          <span class="tech-viz-title">${icon('Activity')}宿主机内存水位</span>
          <span class="tech-viz-pill is-${memPill[1]}">${esc(memPill[0])}</span>
        </div>
        <div class="tech-viz-body">
          <div class="tech-viz-num">
            <div class="tech-viz-val-row" title="${room ? `可用 ${fmtNum(freeMb)} MB${totalMb ? ` / 总计 ${fmtNum(totalMb)} MB` : ''}` : ''}"><strong>${room ? esc(fmtGb(freeMb)) : '—'}</strong><small>${room ? '可用' : ''}</small></div>
            <span class="tech-viz-sub">${room ? (totalMb > 0 ? `已用 ${fmtGb(usedMb)} / 共 ${fmtGb(totalMb)}` : `最低保留阈值 ${fmtGb(minFreeMb)}`) : '宿主机内存由编排器上报'}</span>
          </div>
          ${techRingSVG(room ? (totalMb > 0 ? usedPct : availPct) : 0, memColor, room ? `${totalMb > 0 ? usedPct : availPct}%` : '—', room ? (totalMb > 0 ? '已用' : '可用') : '')}
        </div>
        <div class="tech-viz-foot">
          <div class="tech-mem-track" title="${room ? `已用 ${usedPct}% · 最低保留阈值 ${fmtGb(minFreeMb)}` : '未上报'}">
            <span class="tech-mem-used" style="width:${room ? (totalMb > 0 ? usedPct : Math.max(8, 100 - availPct)) : 0}%;background:${memColor}"></span>
            ${room ? `<i class="tech-mem-limit" style="left:${memLimitPct}%" title="最低保留内存红线（预留 ${fmtGb(minFreeMb)}）"></i>` : ''}
          </div>
          <div class="tech-viz-legend"><span>${room && totalMb > 0 ? `已用 ${usedPct}%` : '可用水位'}</span><span>${room ? `红线预留 ${fmtGb(minFreeMb)}` : '—'}</span></div>
        </div>
      </article>

      <article class="tech-viz-card ${waTone}">
        <div class="tech-viz-head">
          <span class="tech-viz-title">${icon('Phone')}WhatsApp 实时在线</span>
          <span class="tech-viz-pill is-${waPill[1]}">${esc(waPill[0])}</span>
        </div>
        <div class="tech-viz-body">
          <div class="tech-viz-num">
            <div class="tech-viz-val-row"><strong>${onlineAccs}</strong><small>/ ${totalAccs} 号</small></div>
            <span class="tech-viz-sub">${waOnline} / ${sites.length} 子站在线 · 入库 ${fmtNum(totalSeen)} 条</span>
          </div>
          ${techRingSVG(waPct, waColor, totalAccs > 0 ? `${waPct}%` : '—', totalAccs > 0 ? '在线' : '')}
        </div>
        <div class="tech-viz-foot">
          <div class="tech-site-dots">${visibleChips || '<span class="tech-viz-empty">暂无子站</span>'}</div>
        </div>
      </article>

      <article class="tech-viz-card ${syncTone}">
        <div class="tech-viz-head">
          <span class="tech-viz-title">${icon('Database')}静默全量历史回填</span>
          <span class="tech-viz-pill is-${syncPill[1]}">${esc(syncPill[0])}</span>
        </div>
        <div class="tech-viz-body">
          <div class="tech-viz-num">
            <div class="tech-viz-val-row"><strong>${syncPct}%</strong><small>${fmtNum(totalDeep)} / ${fmtNum(totalChats)}</small></div>
            <span class="tech-viz-sub">全站库 ${fmtBytes(totalDbBytes)}（业务 ${fmtBytes(totalSiteDb)}）</span>
          </div>
          ${techRingSVG(syncPct, syncColor, `${syncPct}%`, '完成')}
        </div>
        <div class="tech-viz-foot">
          <div class="tech-mini-bars">${miniBarsHtml}</div>
        </div>
      </article>
    </section>
    <section class="fid-master-card ms-table-card">
      <div class="ms-card-toolbar"><div class="ms-card-title"><h2>${icon('Server')}子站容器、引擎与全量历史回填状态</h2><span>每 30 秒自动刷新 · 仅展示技术指标与数据库体量，不含任何业务内容</span></div></div>
      <div class="fid-table-scroll"><table class="fid-table fid-master-table">
        <thead><tr><th>子站 ID</th><th>容器状态</th><th>WA 状态</th><th>绑定号</th><th>全量历史回填进度</th><th>已同步消息</th><th>事件队列</th><th>业务库 / WA库</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="8" class="fid-master-quiet">暂无子站</td></tr>'}</tbody>
      </table></div>
    </section>
    ${openwaMonitorHTML()}`;
  }

  function hooksTabHTML() {
    if (state.hooksLoading && !state.hooksData) return '<p class="fid-master-note">正在读取独立站接入配置与推送日志…</p>';
    const d = state.hooksData || { endpointPath: '', tokens: [], sites: [], logs: [], stats: {} };
    const st = d.stats || {};
    const endpointUrl = location.origin + (d.endpointPath || '');
    const sites = Array.isArray(d.sites) ? d.sites : [];
    const tokens = Array.isArray(d.tokens) ? d.tokens : [];
    const logs = Array.isArray(d.logs) ? d.logs : [];
    const sampleToken = state.newHookToken?.token || 'scrm_live_YOUR_TOKEN_HERE';
    const firstSite = sites[0]?.siteId || 'guanghui';
    const firstWa = sites.flatMap(s => s.accounts).find(a => a.digits)?.number || '+13039444124';
    const deepLinkExample = `${location.origin}/#new-customer?phone=%2B17876744579&name=Michael%20Reyes%20Garcia&country=US&state=PR&city=las%20piedras&address=52%20Calle%20Luis%20Pales%20Matos&order=%2310482&amount=382.00&currency=USD&source=Facebook%20%E5%B9%BF%E5%91%8A`;
    const curlExample = [
      `curl -X POST "${endpointUrl}" \\`,
      `  -H "Authorization: Bearer ${sampleToken}" \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -d '{`,
      `    "event": "abandoned_checkout",`,
      `    "eventId": "evt_20261202_001",`,
      `    "waPhone": "${firstWa}",`,
      `    "store": "yourshop.com",`,
      `    "customer": {`,
      `      "phone": "+17876744579",`,
      `      "name": "Maria Lopez",`,
      `      "email": "maria@example.com",`,
      `      "note": "结账页停留后离开"`,
      `    },`,
      `    "order": {`,
      `      "number": "CHK-88921",`,
      `      "checkoutId": "chk_88921",`,
      `      "amount": 189.50,`,
      `      "currency": "USD",`,
      `      "checkoutUrl": "https://yourshop.com/checkouts/88921",`,
      `      "shippingAddress": "123 Main St, Austin, TX 78701, US",`,
      `      "items": [{ "name": "Starter Kit", "sku": "SK-01", "variant": "Black", "qty": 2, "price": 94.75 }]`,
      `    },`,
      `    "tags": ["高客单"]`,
      `  }'`,
    ].join('\n');

    const routeTargetOptions = [
      ...sites.map(s => `<option value="site:${esc(s.siteId)}">按子站路由：${esc(s.siteId)}（${esc(s.ownerName)}）</option>`),
      ...sites.flatMap(s => s.accounts.filter(a => a.digits).map(a =>
        `<option value="wa:${esc(a.number)}">按员工 WA 号路由：${esc(a.number)} → ${esc(s.siteId)}（${esc(a.name)}）</option>`
      )),
    ].join('');

    const tokenReveal = state.newHookToken
      ? `<div class="tech-token-reveal">
          <div class="tech-token-reveal-head">
            <strong>新 API Token 已生成（仅此一次展示明文，请立即复制保存）：</strong>
            <div class="tech-provider-actions">
              <button type="button" class="fid-btn blue slim" data-tech="copyNewToken">${icon('Copy')}复制 Token</button>
              <button type="button" class="fid-btn slim" data-tech="dismissNewToken">我已保存</button>
            </div>
          </div>
          <code>${esc(state.newHookToken.token)}</code>
        </div>`
      : '';

    const eventBadge = ev => {
      const map = {
        abandoned_checkout: ['弃单', 'warn'],
        order_created: ['下单', 'on'],
        order_paid: ['已付款', 'on'],
        order_cancelled: ['已取消', 'danger'],
      };
      const [txt, tone] = map[ev] || [ev, 'muted'];
      return `<span class="fid-master-badge is-${tone}">${esc(txt)}</span>`;
    };
    const routeBadge = r => {
      const map = { token: 'Token 绑定', 'wa-phone': '员工 WA 号', site: 'site 参数', 'existing-customer': '老客手机号' };
      return `<span class="tech-route-tag">${esc(map[r] || r)}</span>`;
    };

    const tokenRows = tokens.map(t => `<tr>
      <td><strong>${esc(t.name)}</strong><br><small><code>${esc(t.prefix)}</code></small></td>
      <td>${t.boundSite ? `<span class="fid-master-badge is-on">固定子站 ${esc(t.boundSite)}</span>${t.boundWaPhone ? `<br><small>${esc(t.boundWaPhone)}</small>` : ''}` : '<span class="fid-master-badge is-muted">全站自动路由（按员工 WA 号 / site）</span>'}</td>
      <td>${esc(t.defaultStore || '—')}</td>
      <td><span class="fid-master-badge ${t.enabled ? 'is-on' : 'is-danger'}">${t.enabled ? '启用中' : '已停用'}</span></td>
      <td>${fmtNum(t.useCount)} 次<br><small>${t.lastUsedAt ? esc(fmtDate(t.lastUsedAt)) : '尚未使用'}</small></td>
      <td><div class="fid-master-acts">
        <button type="button" class="link" data-tech="${t.enabled ? 'disableToken' : 'enableToken'}" data-id="${esc(t.id)}" ${state.hooksBusy ? 'disabled' : ''}>${t.enabled ? '停用' : '启用'}</button>
        <button type="button" class="link danger" data-tech="deleteToken" data-id="${esc(t.id)}" ${state.hooksBusy ? 'disabled' : ''}>删除</button>
      </div></td>
    </tr>`).join('');

    const logStatusBadge = l => {
      if (l.status === 'ignored_unregistered') return '<span class="fid-master-badge is-muted" title="已通过 OpenWA 检测确认该手机号未注册 WhatsApp，未写入子站客户档案">未注册WA已忽略</span>';
      if (l.status === 'applied' || l.appliedAt) return '<span class="fid-master-badge is-on">已入客户档案</span>';
      return '<span class="fid-master-badge is-warn">待子站打开同步</span>';
    };

    const logRows = logs.map(l => `<tr>
      <td><code>#${l.seq}</code><br><small>${esc(fmtDate(l.receivedAt))}</small></td>
      <td>${eventBadge(l.event)}</td>
      <td><strong><code>${esc(l.siteId)}</code></strong> ${routeBadge(l.routeBy)}</td>
      <td><code>${esc(l.orderNumber || '—')}</code>${l.store ? `<br><small>${esc(l.store)}</small>` : ''}</td>
      <td>${l.amount ? `${esc(l.currency || 'USD')} ${esc(l.amount)}` : '—'}${l.itemCount ? ` · ${l.itemCount} 件` : ''}</td>
      <td><code>${esc(l.phoneMask)}</code></td>
      <td>${logStatusBadge(l)}</td>
    </tr>`).join('');

    const testBanner = state.hookTestResult
      ? (state.hookTestResult.status === 200 && state.hookTestResult.body?.ok
          ? (state.hookTestResult.body.skipped
              ? `<div class="tech-test-banner"><div class="tech-test-line is-muted"><strong>未注册 WhatsApp 已忽略</strong>：序列号 <code>#${state.hookTestResult.body.seq}</code> · 目标子站 <code>${esc(state.hookTestResult.body.site)}</code> · 原因 <code>${esc(state.hookTestResult.body.reason || 'wa-not-registered')}</code>（未写入客户档案，仅记入下方日志）。</div></div>`
              : `<div class="tech-test-banner is-ok"><div class="tech-test-line is-ok"><strong>模拟推送成功</strong>：序列号 <code>#${state.hookTestResult.body.seq}</code> → 目标子站 <code>${esc(state.hookTestResult.body.site)}</code>（路由方式：${esc(state.hookTestResult.body.routeBy)}，WA 检测：${esc(state.hookTestResult.body.waCheck || 'ok')}，单号 <code>${esc(state.hookTestResult.body.orderNumber)}</code>）。对应子站打开后 5 秒内自动建档、写入订单明细并打标。</div></div>`)
          : `<div class="tech-test-banner is-err"><div class="tech-test-line is-err"><strong>模拟推送失败</strong>（HTTP ${state.hookTestResult.status}）：${esc(state.hookTestResult.body?.error || '请求被拒绝')}</div></div>`)
      : '';

    return `<section class="ms-kpi-grid tech-kpi-4">
      <div class="ms-kpi-card">
        <span class="ms-kpi-label">独立站推送端点（POST JSON）</span>
        <strong class="ms-kpi-val tech-kpi-sm" style="font-size:13px;word-break:break-all"><code>${esc(endpointUrl)}</code></strong>
        <span class="ms-kpi-sub"><button type="button" class="link" data-tech="copyHookUrl">一键复制接口地址</button></span>
      </div>
      <div class="ms-kpi-card">
        <span class="ms-kpi-label">启用中 API Token</span>
        <strong class="ms-kpi-val">${fmtNum(st.activeTokens)} / ${fmtNum(st.totalTokens)}</strong>
        <span class="ms-kpi-sub">支持 Bearer / X-API-Key 鉴权</span>
      </div>
      <div class="ms-kpi-card">
        <span class="ms-kpi-label">累计接收独立站推送</span>
        <strong class="ms-kpi-val">${fmtNum(st.totalEvents)}</strong>
        <span class="ms-kpi-sub">弃单 ${fmtNum(st.abandonedCount)} · 下单 ${fmtNum(st.orderCount)} · 未注册忽略 ${fmtNum(st.ignoredCount)}</span>
      </div>
      <div class="ms-kpi-card${st.pendingEvents > 0 ? ' is-warn' : ''}">
        <span class="ms-kpi-label">待子站同步队列</span>
        <strong class="ms-kpi-val">${fmtNum(st.pendingEvents)}</strong>
        <span class="ms-kpi-sub">${st.pendingEvents > 0 ? '员工打开工作台后 5 秒内自动入档' : '全部推送均已同步至客户档案'}</span>
      </div>
    </section>

    ${tokenReveal}

    <section class="fid-master-card ms-table-card">
      <div class="ms-card-toolbar">
        <div class="ms-card-title">
          <h2>${icon('LockKeyhole')}独立站 API Token 管理</h2>
          <span>可为每个独立站生成固定绑定某个员工子站的专属 Token，也可生成全站 Token 并通过请求中的员工 WhatsApp 号（<code>waPhone</code>）或 <code>site</code> 自动路由</span>
        </div>
      </div>
      <form id="tech-hook-token-form" class="tech-hook-create" novalidate>
        <label class="field">Token 备注名
          <input class="fid-input" type="text" name="name" maxlength="60" required placeholder="如：欧美站-光辉专属 / Shopify总通道">
        </label>
        <label class="field">路由绑定方式
          <select class="fid-select" name="boundSite">
            <option value="">全站动态路由（按员工 WA 号 / site 字段 / 老客手机号）</option>
            ${sites.map(s => `<option value="${esc(s.siteId)}">固定绑定子站：${esc(s.siteId)}（${esc(s.ownerName)}）</option>`).join('')}
          </select>
        </label>
        <label class="field">绑定指定员工 WA 号（选填）
          <input class="fid-input" type="text" name="boundWaPhone" maxlength="24" placeholder="多号子站可填，如 ${esc(firstWa)}">
        </label>
        <label class="field">默认店铺域名（选填）
          <input class="fid-input" type="text" name="defaultStore" maxlength="80" placeholder="如：vialcove.com">
        </label>
        <div class="tech-hook-create-btn">
          <button type="submit" class="fid-btn blue" ${state.hooksBusy ? 'disabled' : ''}>${icon('Plus')}生成 API Token</button>
        </div>
      </form>
      <div class="fid-table-scroll"><table class="fid-table fid-master-table">
        <thead><tr><th>名称 / 前缀</th><th>子站路由策略</th><th>默认店铺</th><th>状态</th><th>调用统计</th><th>操作</th></tr></thead>
        <tbody>${tokenRows || '<tr><td colspan="6" class="fid-master-quiet">尚未创建 API Token，在上方填写名称即可一键生成。</td></tr>'}</tbody>
      </table></div>
    </section>

    <div class="tech-grid-2">
      <section class="fid-master-card tech-provider-card">
        <div class="ms-card-toolbar">
          <div class="ms-card-title"><h2>${icon('Send')}在线模拟推送测试</h2><span>无需敲命令，直接向指定子站或员工 WhatsApp 号发一条模拟弃单/下单事件，验证建档、订单明细与打标</span></div>
        </div>
        <form id="tech-hook-test-form" class="tech-provider-form" novalidate>
          <div class="tech-params-row">
            <label class="field">模拟事件类型
              <select class="fid-select" name="testEvent">
                <option value="abandoned_checkout">独立站弃单（abandoned_checkout）</option>
                <option value="order_paid">独立站已付款下单（order_paid）</option>
                <option value="order_created">独立站创建订单（order_created）</option>
                <option value="order_cancelled">独立站取消订单（order_cancelled）</option>
              </select>
            </label>
            <label class="field">路由目标（子站或员工 WA 号）
              <select class="fid-select" name="testTarget">${routeTargetOptions || `<option value="site:${esc(firstSite)}">${esc(firstSite)}</option>`}</select>
            </label>
          </div>
          <div class="tech-params-row">
            <label class="field">测试客户手机号（含区号）
              <input class="fid-input" type="text" name="testPhone" required value="+14085550198" placeholder="+17876744579">
            </label>
            <label class="field">客户称呼
              <input class="fid-input" type="text" name="testName" value="Test Buyer" placeholder="Maria Lopez">
            </label>
          </div>
          <div class="tech-params-row">
            <label class="field">金额（USD）
              <input class="fid-input" type="text" name="testAmount" value="189.50">
            </label>
            <label class="field">独立站域名
              <input class="fid-input" type="text" name="testStore" value="demo-shop.com">
            </label>
          </div>
          <label class="tech-check-inline">
            <input type="checkbox" name="testSkipWaCheck">
            <span>仅本次模拟跳过 WhatsApp 注册核验（不勾选则按生产真实逻辑自动过滤未注册 WA 号码）</span>
          </label>
          <div class="tech-params-foot">
            <span class="fid-master-quiet">未注册 WA 的新客自动忽略，已注册则建档写明细并打标</span>
            <button type="submit" class="fid-btn blue" ${state.hooksBusy ? 'disabled' : ''}>${icon('Zap')}${state.hooksBusy ? '推送中…' : '发送模拟推送'}</button>
          </div>
          ${testBanner}
        </form>
      </section>

      <section class="fid-master-card tech-provider-card">
        <div class="ms-card-toolbar">
          <div class="ms-card-title"><h2>${icon('FileText')}独立站接入示例（POST JSON）</h2><span>支持 <code>Authorization: Bearer</code> 或 <code>X-API-Key</code>，兼容自研站、n8n、Zapier、Shopify Flow 等任意 HTTP 推送</span></div>
          <button type="button" class="fid-btn slim" data-tech="copyHookCurl">${icon('Copy')}复制 cURL 示例</button>
        </div>
        <pre class="tech-code-pre" id="tech-hook-curl-code">${esc(curlExample)}</pre>
        <div class="tech-hook-notes">
          <strong>独立站后台一键跳转建档（无需 Token）：</strong>在订单/客户手机号旁放电话图标链接，设 <code>target="wa_scrm_desk"</code> 指向 <code>${esc(deepLinkExample)}</code>（也支持 <code>?phone=...&amp;name=...</code>），点击即刻跳回已打开的 SCRM 标签页，自动预填信息并核验 WhatsApp 注册状态，只需点一下「创建」（老客自动直达聊天）。
          <br><strong>路由优先级：</strong>① Token 固定绑定子站（推荐，与 WA 封号换号彻底解耦）→ ② <code>waPhone</code> → ③ <code>site</code> → ④ 老客手机号归属。
          <br><strong>自动过滤未注册 WA：</strong>新客手机号通过目标子站 OpenWA 实时核验；未注册 WhatsApp 时直接返回 <code>200 skipped:true (wa-not-registered)</code>，仅留脱敏日志，不污染客户列表。
          <br><strong>幂等去重：</strong>相同 <code>eventId</code> 或相同「子站+事件+单号+手机号」重推自动返回 <code>200 duplicate:true</code>。
        </div>
      </section>
    </div>

    <section class="fid-master-card ms-table-card">
      <div class="ms-card-toolbar"><div class="ms-card-title"><h2>${icon('History')}最近 50 条独立站推送记录（脱敏）</h2><span>每 30 秒自动刷新 · 仅展示单号、金额、路由结果与同步状态，不暴露客户明文手机号与业务聊天</span></div></div>
      <div class="fid-table-scroll"><table class="fid-table fid-master-table">
        <thead><tr><th>序号 / 时间</th><th>事件</th><th>目标子站 &amp; 路由方式</th><th>单号 / 店铺</th><th>金额 / 商品</th><th>客户手机（脱敏）</th><th>同步状态</th></tr></thead>
        <tbody>${logRows || '<tr><td colspan="7" class="fid-master-quiet">暂无推送记录，可在上方发起一次模拟推送测试。</td></tr>'}</tbody>
      </table></div>
    </section>`;
  }

  function systemTabHTML() {
    if (state.loading) return '<p class="fid-master-note">正在读取运行基线…</p>';
    if (state.failed || !state.data) return '<p class="fid-master-note">暂时无法读取系统信息，请点击「刷新」。</p>';
    const rt = state.data.runtime || {};
    const items = [
      ['主站实例标识', `<code>${esc(rt.siteId || 'master')}</code>`],
      ['Node.js 运行时', `<code>${esc(rt.nodeVersion || '—')}</code>`],
      ['进程已运行时长', esc(fmtUptime(rt.uptimeSec))],
      ['容器时区（TZ）', `<code>${esc(rt.tz || 'UTC')}</code>`],
      ['HTTPS 安全 Cookie', rt.cookieSecure ? '<span class="fid-master-badge is-on">已启用（Secure）</span>' : '<span class="fid-master-badge is-warn">未启用（HTTP 模式）</span>'],
      ['容器自动编排器', state.data.ops?.provisioned ? '<span class="fid-master-badge is-on">已接入</span>' : '<span class="fid-master-badge is-muted">未启用</span>'],
      ['后台历史回填策略', `单会话上限 ${fmtNum(rt.deepSyncLimit)} 条 · 节流间隔 ${fmtNum(rt.deepSyncPauseMs)} ms`],
      ['共享翻译缓存库', `<code>ai-translations.db</code>（${fmtBytes(rt.aiTranslationsDbBytes)}）`],
    ];
    return `<div class="tech-grid-2">
      <section class="fid-master-card">
        <div class="ms-card-toolbar"><div class="ms-card-title"><h2>${icon('Settings')}运行时与安全基线</h2><span>关键配置来源于服务端只读环境变量与运行态探针</span></div></div>
        <dl class="tech-kv-list">${items.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join('')}</dl>
      </section>
      <section class="fid-master-card">
        <div class="ms-card-toolbar"><div class="ms-card-title"><h2>${icon('ShieldCheck')}Tech 运维角色权限隔离边界</h2><span>后端强制最小权限校验，确保系统运维与业务数据物理隔离</span></div></div>
        <ul class="tech-policy-list">
          <li class="is-allow"><strong>允许</strong>：模型服务商 / Base URL / 模型名 / API Key 热配置与连通性测试、全局 AI 开关、默认译文语言/语气与人设库</li>
          <li class="is-allow"><strong>允许</strong>：全站脱敏 AI 调用计数、宿主机容器配额、OpenWA 上游补丁监控、独立站推送 API Token 管理与脱敏日志</li>
          <li class="is-deny"><strong>后端硬隔离（403）</strong>：所有员工子站业务文档 <code>/api/data</code>、主管客户列表与撞单雷达</li>
          <li class="is-deny"><strong>后端硬隔离（403）</strong>：所有聊天记录明细、客户手机号、聊天图片/语音媒体、团队素材库与业务报价单</li>
          <li class="is-deny"><strong>后端硬隔离（403）</strong>：账号创建、停用封存、过户交接与销毁（仅管理员 / 主管按权限执行）</li>
        </ul>
      </section>
    </div>`;
  }

  function sidebarHTML() {
    const openwaWarn = state.openwaMonitor?.ok && ['update-needs-repatch', 'update-low-risk'].includes(state.openwaMonitor.status);
    const navBtn = (id, labelTxt, ico, badge = '', badgeTone = '') =>
      `<button type="button" class="ms-nav-item${state.tab === id ? ' active' : ''}" data-tech="tab" data-id="${id}" title="${esc(labelTxt)}" aria-current="${state.tab === id ? 'page' : 'false'}">
        ${icon(ico)}<span class="ms-nav-label">${esc(labelTxt)}</span>
        ${badge ? `<span class="ms-nav-badge ${badgeTone}">${esc(badge)}</span>` : ''}
      </button>`;
    return `<aside class="ms-sidebar${state.navCollapsed ? ' is-collapsed' : ''}${state.navMobileOpen ? ' is-mobile-open' : ''}" aria-label="Tech 运维导航">
      <div class="ms-side-brand">
        <span class="brand-symbol is-custom-logo"><svg class="wa-brand-svg" viewBox="0 0 40 40" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><defs><linearGradient id="waDeskGradT" x1="4" y1="3" x2="36" y2="37" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#0ea5e9"/><stop offset="52%" stop-color="#0d9488"/><stop offset="100%" stop-color="#2563eb"/></linearGradient></defs><rect width="40" height="40" rx="11" fill="url(#waDeskGradT)"/><path d="M20 8.5C13.37 8.5 8 13.42 8 19.5c0 2.48.9 4.77 2.42 6.62L9.2 31.3a.85.85 0 0 0 1.07 1.02l5.26-1.56c1.38.48 2.89.74 4.47.74 6.63 0 12-4.92 12-11S26.63 8.5 20 8.5Z" fill="#ffffff" fill-opacity="0.97"/><path d="M13.5 16.5l2.55 6.8 3.95-5.15 3.95 5.15 2.55-6.8" stroke="url(#waDeskGradT)" stroke-width="2.55" stroke-linecap="round" stroke-linejoin="round"/><circle cx="30.5" cy="9.5" r="3.2" fill="#38bdf8" stroke="#ffffff" stroke-width="1.6"/></svg></span>
        <div class="ms-side-brand-text"><strong>WA Desk SCRM</strong><small>Tech 运维中心</small></div>
      </div>
      <nav class="ms-nav">
        <div class="ms-nav-sec">AI 聚合配置</div>
        ${navBtn('ai', 'AI 能力与参数', 'Sparkles')}
        ${navBtn('usage', 'AI 用量监控', 'BarChart3')}
        <div class="ms-nav-sec">引擎与基础设施</div>
        ${navBtn('ops', 'OpenWA 与子站运维', 'Server', openwaWarn ? '新版' : '', 'is-info')}
        ${navBtn('hooks', '独立站接入 API', 'Link')}
        ${navBtn('system', '系统基线与隔离', 'ShieldCheck')}
        ${state.onBack ? `<div class="ms-nav-sec">视图切换</div><button type="button" class="ms-nav-item" data-tech="backMaster" title="返回主管/管理员工作台">${icon('ArrowLeft')}<span class="ms-nav-label">返回管理工作台</span></button>` : ''}
      </nav>
      <div class="ms-side-foot">
        <button type="button" class="ms-nav-collapse" data-tech="toggleNav" aria-label="${state.navCollapsed ? '展开侧边栏' : '收起侧边栏'}">${icon(state.navCollapsed ? 'PanelLeftOpen' : 'PanelLeftClose')}<span>${state.navCollapsed ? '展开' : '收起'}</span></button>
      </div>
    </aside>`;
  }

  function render() {
    if (!state.active) return;
    const root = $('#master');
    if (!root) return;
    const meta = {
      ai: ['AI 能力与参数配置', '统一管理全站 AI 能力总开关、默认译文语言、语气、业务背景说明与全站通用 AI 人设，实时下发至所有员工子站。'],
      usage: ['全站 AI 用量监控', '汇总各能力与各子站的脱敏调用次数与字符吞吐，不含任何客户信息与聊天原文。'],
      ops: ['OpenWA 引擎与子站运维', '监控宿主机容器配额与内存、WhatsApp 在线态、后台静默全量历史回填进度及 OpenWA 上游补丁版本。'],
      hooks: ['独立站弃单 / 下单推送 API', '生成管理接入 Token（支持绑定子站或按员工 WhatsApp 号自动路由），在线模拟测试并查看实时推送状态。'],
      system: ['系统安全基线与权限隔离', '查看运行时参数、HTTPS 安全策略及 Tech 运维角色的数据隔离边界。'],
    };
    const [title, desc] = meta[state.tab] || meta.ai;
    const body = state.tab === 'usage' ? usageTabHTML() : state.tab === 'ops' ? opsTabHTML() : state.tab === 'hooks' ? hooksTabHTML() : state.tab === 'system' ? systemTabHTML() : aiTabHTML();

    root.innerHTML = `<div class="ms-shell${state.navCollapsed ? ' is-collapsed' : ''}">
      ${sidebarHTML()}
      ${state.navMobileOpen ? '<div class="ms-nav-backdrop" data-tech="closeMobileNav"></div>' : ''}
      <div class="ms-main">
        <header class="fid-master-top">
          <button type="button" class="icon-button ms-mobile-menu" data-tech="toggleMobileNav" aria-label="展开导航">${icon('Menu')}</button>
          <span class="fid-master-title tech-role-pill">Tech 运维视角</span>
          ${state.apiPrefix === '/tech' ? '<span class="fid-master-badge is-on" title="独立会话 Cookie（Path=/tech），与主站业务账号互不干扰">独立通道 /tech</span>' : ''}
          <span class="ms-top-crumb">${esc(title)}</span>
          ${openwaTopbarPillHTML()}
          <div class="ms-top-right">
            <div class="wa-tz-switcher" data-wa-tz-host="tech"></div>
            <div class="wa-notify-host" data-wa-notify-host="tech"></div>
            <span class="fid-master-user">${esc(state.user.name)}（${esc(state.user.username)}）</span>
            <button type="button" class="fid-btn slim" data-tech="leave">${icon('LogOut')}退出登录</button>
          </div>
        </header>
        <div class="fid-master-body">
          <div class="fid-master-bar"><div><h1>${esc(title)}</h1><p>${esc(desc)}</p></div><div class="ms-bar-ops"><button type="button" class="fid-btn" data-tech="reload">${icon('RefreshCw')}刷新</button></div></div>
          <div class="ms-admin-stack">${body}</div>
        </div>
      </div>
    </div>`;
    paintIcons(root);
    window.WA_TZ?.mount(root.querySelector('[data-wa-tz-host]'));
    window.WA_NOTIFY?.mount(root.querySelector('[data-wa-notify-host]'));
    window.WA_NOTIFY?.setBadge(0, { baseTitle: 'WA Desk SCRM · Tech 运维中心' });
  }

  let wired = false;
  function wire() {
    if (wired) return;
    wired = true;
    document.addEventListener('pointerover', event => {
      if (!state.active) return;
      const btn = event.target.closest?.('[data-tech-openwa-btn]');
      if (!btn) return;
      openOpenwaPop(btn, false);
    });
    document.addEventListener('pointerout', event => {
      if (!state.active) return;
      const btn = event.target.closest?.('[data-tech-openwa-btn]');
      if (!btn) return;
      if (btn.contains(event.relatedTarget) || owPopEl?.contains(event.relatedTarget)) return;
      if (!owPopPinned) scheduleHideOpenwaPop();
    });
    document.addEventListener('keydown', event => {
      if (state.active && event.key === 'Escape' && owPopEl && !owPopEl.hidden) closeOpenwaPop();
    });
    window.addEventListener('resize', () => {
      if (state.active && owPopEl && !owPopEl.hidden && owPopAnchor) positionOpenwaPop(owPopAnchor);
    });
    window.addEventListener('wa-tz-changed', () => {
      if (state.active && owPopEl && !owPopEl.hidden) renderOpenwaPop();
    });
    document.addEventListener('click', async event => {
      if (!state.active) return;
      const owBtn = event.target.closest?.('[data-tech-openwa-btn]');
      if (owBtn) {
        event.preventDefault();
        if (owPopEl && !owPopEl.hidden && owPopPinned) closeOpenwaPop();
        else openOpenwaPop(owBtn, true);
        return;
      }
      const btn = event.target.closest?.('[data-tech]');
      if (!btn) {
        if (owPopEl && !owPopEl.hidden && !owPopEl.contains(event.target)) closeOpenwaPop();
        return;
      }
      const act = btn.dataset.tech, id = btn.dataset.id;
      if (act === 'tab') {
        state.tab = id || 'ai';
        state.navMobileOpen = false;
        render();
        if (state.tab === 'ops' && !state.openwaMonitor) loadOpenwaMonitor(false);
        if (state.tab === 'hooks') loadStoreHooks({ silent: Boolean(state.hooksData) });
        return;
      }
      if (act === 'toggleNav') { state.navCollapsed = !state.navCollapsed; render(); return; }
      if (act === 'toggleMobileNav') { state.navMobileOpen = !state.navMobileOpen; render(); return; }
      if (act === 'closeMobileNav') { state.navMobileOpen = false; render(); return; }
      if (act === 'reload') { await loadOverview(); if (state.tab === 'ops') loadOpenwaMonitor(false); if (state.tab === 'hooks') loadStoreHooks(); return; }
      if (act === 'close') { closeDialog(); return; }
      if (act === 'leave') {
        await req('/api/auth/logout', { method: 'POST', body: {} });
        location.reload();
        return;
      }
      if (act === 'backMaster' && typeof state.onBack === 'function') {
        stop();
        state.onBack();
        return;
      }
      if (act === 'openwaCheck') { loadOpenwaMonitor(true); return; }
      if (act === 'openwaGotoOps') { closeOpenwaPop(); state.tab = 'ops'; render(); return; }
      if (act === 'openwaCopyPrompt') {
        const text = state.openwaMonitor?.aiPrompt || state.openwaMonitor?.stale?.aiPrompt || '';
        if (!text) return say('当前已是最新版本，无需重做补丁。');
        const ok = copyText(text);
        if (ok) {
          owCopied = true;
          renderOpenwaPop();
          clearTimeout(owCopiedTimer);
          owCopiedTimer = setTimeout(() => { owCopied = false; renderOpenwaPop(); }, 2000);
        }
        say(ok ? '已复制 AI 补丁适配指令。' : '复制失败，请手动复制。');
        return;
      }
      if (act === 'toggleTextKey') { state.showTextKey = !state.showTextKey; render(); return; }
      if (act === 'toggleVoiceKey') { state.showVoiceKey = !state.showVoiceKey; render(); return; }
      if (act === 'testProvider') { await testProviderConfig(); return; }
      if (act === 'resetProvider') { await saveProviderConfig({ reset: true }); return; }
      if (act === 'copyHookUrl') {
        const u = location.origin + (state.hooksData?.endpointPath || '');
        say(copyText(u) ? '已复制独立站推送接口地址。' : '复制失败，请手动复制。');
        return;
      }
      if (act === 'copyHookCurl') {
        const txt = $('#tech-hook-curl-code')?.textContent || '';
        say(copyText(txt) ? '已复制 cURL 调用示例。' : '复制失败，请手动复制。');
        return;
      }
      if (act === 'copyNewToken') {
        say(copyText(state.newHookToken?.token || '') ? '已复制新 API Token。' : '复制失败，请手动复制。');
        return;
      }
      if (act === 'dismissNewToken') { state.newHookToken = null; render(); return; }
      if (act === 'enableToken') { await mutateStoreToken(id, 'enable'); return; }
      if (act === 'disableToken') { await mutateStoreToken(id, 'disable'); return; }
      if (act === 'deleteToken') { await mutateStoreToken(id, 'delete'); return; }
      if (act === 'personaAdd') { personaModal(null); return; }
      if (act === 'personaEdit') {
        const p = (state.data?.personas || []).find(item => item.id === id);
        if (p) personaModal(p);
        return;
      }
      if (act === 'personaDefault') {
        const list = state.data?.personas || [];
        if (!list.some(p => p.id === id)) return;
        await saveAiPatch({ personas: list, defaultPersona: id }, '已更新全站默认 AI 人设。');
        return;
      }
      if (act === 'personaDelete') {
        const list = state.data?.personas || [];
        const target = list.find(p => p.id === id);
        if (!target) return;
        const next = list.filter(p => p.id !== id);
        const nextDef = state.data.defaultPersona === id ? (next[0]?.id || '') : state.data.defaultPersona;
        await saveAiPatch({ personas: next, defaultPersona: nextDef }, `已删除全站人设「${target.name}」。`);
      }
    });

    document.addEventListener('change', async event => {
      if (!state.active || !state.data) return;
      const cap = event.target?.dataset?.techCap;
      if (cap) {
        const next = cloneConfig(state.draft || state.data.aiConfig);
        next.enabled[cap] = Boolean(event.target.checked);
        state.draft = next;
        await saveAiPatch({ aiConfig: next }, `${CAPS.find(c => c.id === cap)?.name || cap} 已${next.enabled[cap] ? '全局开启' : '全局停用'}。`);
        return;
      }
      if (event.target?.dataset?.techGuard) {
        const next = cloneConfig(state.draft || state.data.aiConfig);
        next.sendGuard = Boolean(event.target.checked);
        state.draft = next;
        await saveAiPatch({ aiConfig: next }, `全站默认发送保护已${next.sendGuard ? '开启' : '关闭'}。`);
        return;
      }
      if (event.target.closest?.('#tech-provider-form')) {
        const form = event.target.closest('#tech-provider-form');
        const d = state.providerDraft || cloneProviderConfig(state.data.providerConfig);
        const name = event.target.name;
        if (name === 'textProvider') {
          const prevPreset = TEXT_PROVIDERS.find(p => p.id === d.text.provider);
          d.text.provider = event.target.value;
          if (prevPreset?.baseUrl && d.text.baseUrl === prevPreset.baseUrl) d.text.baseUrl = '';
          state.providerDraft = d;
          state.providerDirty = true;
          render();
          return;
        }
        if (name === 'voiceProvider') {
          const prevPreset = VOICE_PROVIDERS_UI.find(p => p.id === d.voice.provider);
          d.voice.provider = event.target.value;
          if (prevPreset?.baseUrl && d.voice.baseUrl === prevPreset.baseUrl) d.voice.baseUrl = '';
          if (prevPreset?.modelHint && d.voice.model === prevPreset.modelHint) d.voice.model = '';
          state.providerDraft = d;
          state.providerDirty = true;
          render();
          return;
        }
        if (name === 'voiceSameKey') {
          d.voice.sameKey = Boolean(event.target.checked);
          state.providerDraft = d;
          state.providerDirty = true;
          render();
          return;
        }
        if (form) {
          d.text.reasoning = form.elements.textReasoning.value;
          d.text.limitField = form.elements.textLimitField.value;
          state.providerDraft = d;
          state.providerDirty = true;
        }
        return;
      }
      if (event.target.closest?.('#tech-ai-params')) {
        state.dirty = true;
      }
    });

    document.addEventListener('input', event => {
      if (!state.active) return;
      if (event.target.closest?.('#tech-provider-form')) {
        const d = state.providerDraft || cloneProviderConfig(state.data?.providerConfig);
        const n = event.target.name, v = event.target.value;
        if (n === 'textModel') d.text.model = v;
        else if (n === 'textBaseUrl') d.text.baseUrl = v;
        else if (n === 'textApiKey') d.text.apiKey = v;
        else if (n === 'textMaxTokens') d.text.maxOutputTokens = v;
        else if (n === 'textTimeoutMs') d.text.timeoutMs = v;
        else if (n === 'voiceModel') d.voice.model = v;
        else if (n === 'voiceBaseUrl') d.voice.baseUrl = v;
        else if (n === 'voiceApiKey') d.voice.apiKey = v;
        state.providerDraft = d;
        state.providerDirty = true;
        return;
      }
      if (event.target.closest?.('#tech-ai-params')) state.dirty = true;
    });

    document.addEventListener('submit', async event => {
      if (!state.active) return;
      if (event.target?.id === 'tech-provider-form') {
        event.preventDefault();
        await saveProviderConfig({ reset: false });
        return;
      }
      if (event.target?.id === 'tech-hook-token-form') {
        event.preventDefault();
        await createStoreToken(event.target);
        return;
      }
      if (event.target?.id === 'tech-hook-test-form') {
        event.preventDefault();
        await fireStoreHookTest(event.target);
        return;
      }
      if (event.target?.id === 'tech-ai-params') {
        event.preventDefault();
        const form = event.target;
        const next = cloneConfig(state.draft || state.data?.aiConfig);
        next.readLanguage = form.elements.readLanguage.value;
        next.tone = form.elements.tone.value;
        next.business = form.elements.business.value.trim().slice(0, 600);
        state.draft = next;
        await saveAiPatch({ aiConfig: next }, '全站 AI 默认参数已保存并实时下发。');
        return;
      }
      if (event.target?.id === 'tech-persona-form') {
        event.preventDefault();
        const form = event.target;
        const editId = form.elements.id.value.trim();
        const name = form.elements.name.value.trim().slice(0, 30);
        const text = form.elements.text.value.trim().slice(0, 4000);
        if (!name || !text) return say('请完整填写人设名称和内容。');
        const list = (state.data?.personas || []).slice();
        let next, def = state.data?.defaultPersona || '';
        if (editId && list.some(p => p.id === editId)) {
          next = list.map(p => (p.id === editId ? { ...p, name, text } : p));
        } else {
          if (list.length >= 20) return say('最多支持 20 个全站人设。');
          const id = 'sp_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
          next = [...list, { id, name, text }];
          if (!def) def = id;
        }
        const ok = await saveAiPatch({ personas: next, defaultPersona: def }, editId ? '全站人设已更新。' : '已添加全站通用人设并实时生效。');
        if (ok) closeDialog();
      }
    });
  }

  function stop() {
    state.active = false;
    closeOpenwaPop();
    if (state.timer) { clearInterval(state.timer); state.timer = null; }
  }

  window.WA_TECH = function openTechConsole(user, { onBack = null, apiPrefix = '' } = {}) {
    wire();
    stop();
    state.user = user;
    state.onBack = onBack;
    state.apiPrefix = apiPrefix || '';
    state.active = true;
    state.tab = 'ai';
    state.dirty = false;
    state.draft = null;
    state.providerDirty = false;
    state.providerDraft = null;
    state.providerTestResult = null;
    state.showTextKey = false;
    state.showVoiceKey = false;
    state.hooksData = null;
    state.newHookToken = null;
    state.hookTestResult = null;
    const root = $('#master');
    $('#app-shell').hidden = true;
    $('#subsite-login').hidden = true;
    root.setAttribute('aria-label', 'Tech 运维中心');
    root.hidden = false;
    loadOverview();
    loadOpenwaMonitor(false);
    state.timer = setInterval(() => {
      if (state.active && !document.hidden && !$('#dialog')?.open && !state.dirty && !state.providerDirty) {
        loadOverview({ silent: true });
        if (state.tab === 'hooks' && !state.hooksBusy) loadStoreHooks({ silent: true });
      }
    }, 30000);
  };
})();
