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
    { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', modelHint: 'gpt-6.2-sol' },
    { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', modelHint: 'deepseek-chat' },
    { id: 'groq', name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', modelHint: 'llama-3.3-70b-versatile' },
    { id: 'other', name: '自定义 OpenAI 兼容服务（中转 / 私有部署）', baseUrl: '', modelHint: '例如：gemini-4-hydrogen / gpt-6.2-astra' },
  ];
  const FALLBACK_PROVIDERS_UI = [
    { id: '', name: '停用备用通道', baseUrl: '', modelHint: '' },
    ...TEXT_PROVIDERS,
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
    'unsupported-fallback-provider': '不支持的备用通道服务商',
    'invalid-fallback-base-url': '备用接口地址必须以 http:// 或 https:// 开头',
    'missing-fallback-address': '自定义备用服务必须填写接口地址（Base URL）',
    'missing-fallback-model': '启用备用通道时请填写模型名称',
    'bad-fallback-reasoning-effort': '备用通道推理强度参数无效',
    'invalid-fallback-max-tokens': '备用通道最大输出 Token 需为 256–32768 之间的整数',
    'invalid-fallback-timeout': '备用通道超时时间需为 5000–120000 毫秒之间的整数',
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
    showFallbackKey: false,
    showVoiceKey: false,
    jumpsData: null,
    jumpsLoading: false,
    jumpDraft: null,
    ssoData: null,
    ssoLoading: false,
    ssoSaving: false,
    ssoTesting: false,
    ssoTestResult: null,
    ssoToggling: '',
    ssoSearch: '',
    proxiesData: null,
    proxiesLoading: false,
    proxyEditingSite: '',
    proxyDraft: null,
    proxyShowPass: false,
    proxySaving: false,
    proxyTesting: false,
    proxyTestResult: null,
    proxyApplying: '',
    proxyGlobalSaving: false,
    emailData: null,
    emailLoading: false,
    emailDnsLoading: false,
    emailEditingStore: '',
    emailDraft: null,
    emailShowToken: false,
    emailSaving: false,
    emailGlobalSaving: false,
    emailTesting: false,
    emailTestResult: null,
    emailRotatingSecret: false,
    emailRevealedSecret: '',
    emailWorkerOpen: false,
    emailWorkerScript: '',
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
    const t = pc?.text || {}, f = pc?.fallback || {}, v = pc?.voice || {};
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
      fallback: {
        provider: f.provider || '',
        baseUrl: f.customBaseUrl ?? '',
        model: f.model || '',
        apiKey: '',
        reasoning: f.reasoning || '',
        limitField: f.limitField || '',
        maxOutputTokens: String(f.maxOutputTokens || 4096),
        timeoutMs: String(f.timeoutMs || 30000),
        sameKey: Boolean(f.sameKey),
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
      fallback: {
        provider: d.fallback.provider,
        baseUrl: d.fallback.baseUrl.trim(),
        model: d.fallback.model.trim(),
        apiKey: d.fallback.sameKey ? '' : d.fallback.apiKey.trim(),
        reasoning: d.fallback.reasoning,
        limitField: d.fallback.limitField,
        maxOutputTokens: d.fallback.maxOutputTokens.trim(),
        timeoutMs: d.fallback.timeoutMs.trim(),
        sameKey: Boolean(d.fallback.sameKey),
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
    state.showFallbackKey = false;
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
      timeout: 40000,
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

  function defaultJumpDraft() {
    return {
      phone: '+17876744579',
      name: 'Michael Reyes Garcia',
      country: 'US',
      state: 'PR',
      city: 'las piedras',
      address: '52 Calle Luis Pales Matos',
      order: '#10482',
      amount: '382.00',
      event: 'order_created',
      store: 'vialcove.com',
      source: 'Facebook 广告',
    };
  }

  function buildJumpUrl(draft) {
    const d = draft || defaultJumpDraft();
    const p = new URLSearchParams();
    if (String(d.phone || '').trim()) p.set('phone', String(d.phone).trim());
    if (String(d.name || '').trim()) p.set('name', String(d.name).trim());
    if (String(d.country || '').trim()) p.set('country', String(d.country).trim());
    if (String(d.state || '').trim()) p.set('state', String(d.state).trim());
    if (String(d.city || '').trim()) p.set('city', String(d.city).trim());
    if (String(d.address || '').trim()) p.set('address', String(d.address).trim());
    if (String(d.order || '').trim()) p.set('order', String(d.order).trim());
    if (String(d.amount || '').trim()) {
      p.set('amount', String(d.amount).trim());
      p.set('currency', 'USD');
    }
    if (String(d.event || '').trim() && d.event !== 'general') p.set('event', String(d.event).trim());
    if (String(d.store || '').trim()) p.set('store', String(d.store).trim());
    if (String(d.source || '').trim()) p.set('source', String(d.source).trim());
    return `${location.origin}/#new-customer?${p.toString()}`;
  }

  async function loadStoreJumps({ silent = false } = {}) {
    if (!silent) { state.jumpsLoading = true; render(); }
    const res = await req('/api/site/tech/store-jumps');
    state.jumpsLoading = false;
    if (res.status === 401) { location.reload(); return; }
    if (res.status === 200 && res.body) state.jumpsData = res.body;
    render();
  }

  async function loadSsoConfig({ silent = false } = {}) {
    if (!silent) { state.ssoLoading = true; render(); }
    const res = await req('/api/site/tech/sso');
    state.ssoLoading = false;
    if (res.status === 401) { location.reload(); return; }
    if (res.status === 200 && res.body) state.ssoData = res.body;
    render();
  }

  async function saveSsoConnection(form) {
    if (state.ssoSaving) return;
    const issuerUrl = String(form.elements.issuerUrl?.value || '').trim();
    const clientId = String(form.elements.clientId?.value || '').trim();
    const clientSecret = String(form.elements.clientSecret?.value || '').trim();
    const payload = { issuerUrl, clientId };
    if (clientSecret) payload.clientSecret = clientSecret;
    state.ssoSaving = true;
    render();
    const res = await req('/api/site/tech/sso', { method: 'PUT', body: payload });
    state.ssoSaving = false;
    if (res.status === 401) { location.reload(); return; }
    if (res.status === 200 && res.body) {
      state.ssoData = res.body;
      state.ssoTestResult = null;
      say('独立认证服务（OIDC）连接配置已保存。');
    } else {
      say(res.body?.error === 'invalid-request' ? '保存失败：请检查 Issuer URL 是否为有效的 https:// 地址。' : '保存失败，请稍后重试。');
    }
    render();
  }

  async function testSsoConnection() {
    if (state.ssoTesting) return;
    const form = $('#tech-sso-form');
    const body = form ? {
      issuerUrl: String(form.elements.issuerUrl?.value || '').trim(),
      clientId: String(form.elements.clientId?.value || '').trim(),
      clientSecret: String(form.elements.clientSecret?.value || '').trim(),
    } : {};
    state.ssoTesting = true;
    state.ssoTestResult = null;
    render();
    const res = await req('/api/site/tech/sso/test', { method: 'POST', body, timeout: 12000 });
    state.ssoTesting = false;
    state.ssoTestResult = res.status === 200 && res.body ? res.body : { ok: false, error: '请求失败或超时' };
    render();
  }

  async function toggleSsoAccount(username, enabled) {
    if (!username || state.ssoToggling) return;
    state.ssoToggling = username;
    render();
    const res = await req('/api/site/tech/sso', { method: 'PUT', body: { toggleUser: { username, enabled: Boolean(enabled) } } });
    state.ssoToggling = '';
    if (res.status === 401) { location.reload(); return; }
    if (res.status === 200 && res.body) {
      state.ssoData = res.body;
      const rev = Number(res.body.revokedSessions || 0);
      say(enabled
        ? `账号 ${username} 已强制开启 Passkey / SSO${rev > 0 ? `（已注销 ${rev} 个旧会话，刷新后将跳转认证中心）` : '（下次登录将强制跳转认证中心）'}。`
        : `账号 ${username} 已关闭 SSO，恢复原生密码登录。`);
    } else {
      say('更新账号开关失败，请重试。');
    }
    render();
  }

  function clientParseProxyLine(raw, fallbackProto = 'socks5') {
    const s = String(raw || '').trim();
    if (!s) return null;
    const defP = ['http', 'https', 'socks5'].includes(fallbackProto) ? fallbackProto : 'socks5';
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) || s.includes('@')) {
      try {
        const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `${defP}://${s}`);
        let proto = u.protocol.replace(/:$/, '').toLowerCase();
        if (proto === 'socks5h') proto = 'socks5';
        if (!['http', 'https', 'socks5'].includes(proto)) return null;
        const host = u.hostname.replace(/^\[|\]$/g, '');
        const port = u.port ? Number(u.port) : (proto === 'socks5' ? 1080 : (proto === 'https' ? 443 : 8080));
        if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
        return {
          protocol: proto,
          host,
          port: String(port),
          username: u.username ? decodeURIComponent(u.username) : '',
          password: u.password ? decodeURIComponent(u.password) : '',
        };
      } catch { return null; }
    }
    const parts = s.split(':');
    if (parts.length === 2 || parts.length >= 4) {
      const host = parts[0].trim();
      const port = Number(parts[1]);
      if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
      return {
        protocol: defP,
        host,
        port: String(port),
        username: parts.length >= 4 ? parts[2] : '',
        password: parts.length >= 4 ? parts.slice(3).join(':') : '',
      };
    }
    return null;
  }

  function makeProxyDraft(siteItem) {
    const c = siteItem?.config;
    return {
      quickUrl: '',
      enabled: c ? Boolean(c.enabled) : true,
      protocol: c?.protocol || 'socks5',
      host: c?.host || '',
      port: c?.port ? String(c.port) : '',
      username: c?.username || '',
      password: '',
      hasPassword: Boolean(c?.hasPassword),
      clearPassword: false,
      failoverToDirect: c ? c.failoverToDirect !== false : true,
      autoRecover: c ? c.autoRecover !== false : true,
      dropDirectOnRecover: Boolean(c?.dropDirectOnRecover),
      forceDirect: Boolean(c?.forceDirect),
      note: c?.note || '',
    };
  }

  function syncProxyDraftFromForm() {
    const form = $('#tech-proxy-site-form');
    if (!form || !state.proxyDraft) return state.proxyDraft;
    const d = state.proxyDraft;
    d.quickUrl = String(form.elements.quickUrl?.value || '');
    d.protocol = String(form.elements.protocol?.value || d.protocol || 'socks5');
    d.host = String(form.elements.host?.value || '').trim();
    d.port = String(form.elements.port?.value || '').trim();
    d.username = String(form.elements.username?.value || '').trim();
    d.password = String(form.elements.password?.value || '');
    d.clearPassword = Boolean(form.elements.clearPassword?.checked);
    d.enabled = Boolean(form.elements.enabled?.checked);
    d.failoverToDirect = Boolean(form.elements.failoverToDirect?.checked);
    d.autoRecover = Boolean(form.elements.autoRecover?.checked);
    d.dropDirectOnRecover = Boolean(form.elements.dropDirectOnRecover?.checked);
    d.forceDirect = Boolean(form.elements.forceDirect?.checked);
    d.note = String(form.elements.note?.value || '').trim();
    return d;
  }

  // ---- Phase 3 (SCRM-007): Per-store Cloudflare Email Channel Management ----
  function makeEmailDraft(ch) {
    return {
      storeId: ch.storeId,
      storeDomain: ch.storeDomain || '',
      emailDomain: ch.emailDomain || ch.storeDomain || '',
      cfAccountLabel: ch.cfAccountLabel || '',
      accountId: '',
      clearAccountId: false,
      apiToken: '',
      clearApiToken: false,
      fromPrefix: ch.fromPrefix || state.emailData?.global?.defaultPrefix || 'support',
      fromName: ch.fromName || '',
      replyTo: ch.replyTo || '',
      useAgentEnglishName: ch.useAgentEnglishName || 'inherit',
      enabled: Boolean(ch.enabledFlag ?? ch.enabled),
      note: ch.note || '',
      testTo: '',
    };
  }

  function syncEmailDraftFromForm() {
    const form = $('#tech-email-store-form');
    if (!form || !state.emailDraft) return state.emailDraft;
    const d = state.emailDraft;
    d.emailDomain = String(form.elements.emailDomain?.value || d.emailDomain).trim().toLowerCase();
    d.cfAccountLabel = String(form.elements.cfAccountLabel?.value || '').trim();
    d.accountId = String(form.elements.accountId?.value || '').trim();
    d.clearAccountId = Boolean(form.elements.clearAccountId?.checked);
    d.apiToken = String(form.elements.apiToken?.value || '').trim();
    d.clearApiToken = Boolean(form.elements.clearApiToken?.checked);
    d.fromPrefix = String(form.elements.fromPrefix?.value || 'support').trim().toLowerCase();
    d.fromName = String(form.elements.fromName?.value || '').trim();
    d.replyTo = String(form.elements.replyTo?.value || '').trim();
    d.useAgentEnglishName = String(form.elements.useAgentEnglishName?.value || 'inherit');
    d.enabled = Boolean(form.elements.enabled?.checked);
    d.note = String(form.elements.note?.value || '').trim();
    d.testTo = String(form.elements.testTo?.value || '').trim();
    return d;
  }

  async function loadEmailChannels({ silent = false, checkDns = false, worker = false } = {}) {
    if (!silent) { state.emailLoading = true; render(); }
    if (checkDns) { state.emailDnsLoading = true; render(); }
    const params = [];
    if (checkDns) params.push('checkDns=1');
    if (worker) params.push('worker=1');
    const qs = params.length ? ('?' + params.join('&')) : '';
    const res = await req('/api/site/tech/email' + qs, { timeout: checkDns ? 25000 : 12000 });
    state.emailLoading = false;
    state.emailDnsLoading = false;
    if (res.status === 401) { location.reload(); return; }
    if (res.status === 200 && res.body) {
      const prevDns = state.emailData?.dns || {};
      state.emailData = {
        ...res.body,
        dns: Object.keys(res.body.dns || {}).length ? res.body.dns : prevDns,
      };
      if (typeof res.body.workerScript === 'string' && res.body.workerScript) {
        state.emailWorkerScript = res.body.workerScript;
      }
      render();
    } else if (!silent) {
      say(res.body?.message || '无法读取邮件通道配置。');
      render();
    }
  }

  async function saveEmailGlobal(form) {
    if (state.emailGlobalSaving) return;
    state.emailGlobalSaving = true;
    render();
    const payload = {
      global: {
        defaultPrefix: String(form.elements.defaultPrefix?.value || 'support').trim().toLowerCase() || 'support',
        useAgentEnglishName: Boolean(form.elements.useAgentEnglishName?.checked),
        allowAgentPrefixOverride: Boolean(form.elements.allowAgentPrefixOverride?.checked),
        includeUnsubscribeFooter: Boolean(form.elements.includeUnsubscribeFooter?.checked),
        publicBaseUrl: String(form.elements.publicBaseUrl?.value || '').trim(),
      },
    };
    const res = await req('/api/site/tech/email', { method: 'PUT', body: payload });
    state.emailGlobalSaving = false;
    if (res.status === 200 && res.body) {
      const prevDns = state.emailData?.dns || {};
      state.emailData = { ...res.body, dns: prevDns };
      say('全局邮件发件策略已保存。');
    } else {
      say(res.body?.message || '保存全局邮件策略失败。');
    }
    render();
  }

  async function saveEmailChannel() {
    if (state.emailSaving || !state.emailDraft) return;
    const d = syncEmailDraftFromForm();
    state.emailSaving = true;
    render();
    const payload = {
      storeId: d.storeId,
      storeDomain: d.storeDomain,
      emailDomain: d.emailDomain,
      cfAccountLabel: d.cfAccountLabel,
      fromPrefix: d.fromPrefix,
      fromName: d.fromName,
      replyTo: d.replyTo,
      useAgentEnglishName: d.useAgentEnglishName,
      enabled: Boolean(d.enabled),
      note: d.note,
      ...(d.accountId ? { accountId: d.accountId } : {}),
      ...(d.clearAccountId ? { clearAccountId: true } : {}),
      ...(d.apiToken ? { apiToken: d.apiToken } : {}),
      ...(d.clearApiToken ? { clearApiToken: true } : {}),
    };
    const res = await req('/api/site/tech/email', { method: 'PUT', body: payload, timeout: 15000 });
    state.emailSaving = false;
    if (res.status === 200 && res.body) {
      const prevDns = state.emailData?.dns || {};
      state.emailData = { ...res.body, dns: prevDns };
      const fresh = (res.body.channels || []).find(x => x.storeId === d.storeId);
      if (fresh) state.emailDraft = makeEmailDraft(fresh);
      state.emailShowToken = false;
      say(`店铺 ${d.storeId}（${d.emailDomain}）邮件通道已保存。`);
    } else {
      say(res.body?.message || '保存邮件通道失败。');
    }
    render();
  }

  async function removeEmailChannel(storeId) {
    if (!confirm(`确定清空店铺 ${storeId} 已保存的 Cloudflare 邮件凭据与配置？\n（仅移除发信通道，不会删除历史客户邮件记录）`)) return;
    const res = await req('/api/site/tech/email', { method: 'PUT', body: { storeId, remove: true } });
    if (res.status === 200 && res.body) {
      const prevDns = state.emailData?.dns || {};
      state.emailData = { ...res.body, dns: prevDns };
      if (state.emailEditingStore === storeId) {
        state.emailEditingStore = '';
        state.emailDraft = null;
        state.emailTestResult = null;
      }
      say(`已清空店铺 ${storeId} 的邮件通道配置。`);
    } else {
      say(res.body?.message || '清空失败。');
    }
    render();
  }

  async function testEmailChannel() {
    if (state.emailTesting || !state.emailDraft) return;
    const d = syncEmailDraftFromForm();
    state.emailTesting = true;
    state.emailTestResult = null;
    render();
    const res = await req('/api/site/tech/email/test', {
      method: 'POST',
      body: {
        storeId: d.storeId,
        emailDomain: d.emailDomain,
        fromPrefix: d.fromPrefix,
        fromName: d.fromName,
        ...(d.accountId ? { accountId: d.accountId } : {}),
        ...(d.apiToken ? { apiToken: d.apiToken } : {}),
        ...(d.testTo ? { testTo: d.testTo } : {}),
      },
      timeout: 25000,
    });
    state.emailTesting = false;
    if (res.status === 200 && res.body) {
      state.emailTestResult = res.body;
      if (res.body.dns && state.emailData) {
        state.emailData.dns = { ...(state.emailData.dns || {}), [d.emailDomain]: res.body.dns };
      }
      say(res.body.ok ? (d.testTo ? 'Token 有效且测试邮件已发出。' : 'Cloudflare Token 验证通过。') : (`检测未通过：${res.body.error || '未知错误'}`));
      loadEmailChannels({ silent: true });
    } else {
      state.emailTestResult = { ok: false, error: res.body?.message || '测试请求失败' };
      say(state.emailTestResult.error);
      render();
    }
  }

  async function rotateEmailInboundSecret() {
    if (state.emailRotatingSecret) return;
    const hasPrev = Boolean(state.emailData?.inbound?.hasSecret);
    if (hasPrev && !confirm('确定轮换入站 Webhook 密钥？\n轮换后需同步更新所有 Cloudflare Email Worker 的 SCRM_EMAIL_SECRET 变量。')) return;
    state.emailRotatingSecret = true;
    render();
    const res = await req('/api/site/tech/email/secret', { method: 'POST', body: {} });
    state.emailRotatingSecret = false;
    if (res.status === 200 && res.body?.secret) {
      state.emailRevealedSecret = res.body.secret;
      if (state.emailData && res.body.inbound) state.emailData.inbound = res.body.inbound;
      say('已生成新入站密钥，请立即复制保存（刷新或关闭后不再回显明文）。');
    } else {
      say(res.body?.message || '生成入站密钥失败。');
    }
    render();
  }

  async function loadProxies({ silent = false, refreshIp = false } = {}) {
    if (!silent) { state.proxiesLoading = true; render(); }
    const res = await req('/api/site/tech/proxies' + (refreshIp ? '?refreshIp=1' : ''), { timeout: 15000 });
    state.proxiesLoading = false;
    if (res.status === 401) { location.reload(); return; }
    if (res.status === 200 && res.body) {
      state.proxiesData = res.body;
    }
    render();
  }

  async function saveProxyGlobal(form) {
    if (state.proxyGlobalSaving) return;
    state.proxyGlobalSaving = true;
    render();
    const payload = {
      global: {
        probeIntervalSec: Number(form.elements.probeIntervalSec?.value || 30),
        probeTimeoutMs: Number(form.elements.probeTimeoutMs?.value || 8000),
        failThreshold: Number(form.elements.failThreshold?.value || 2),
        recoverThreshold: Number(form.elements.recoverThreshold?.value || 3),
        ipCheckIntervalSec: Number(form.elements.ipCheckIntervalSec?.value || 600),
      },
    };
    const res = await req('/api/site/tech/proxies', { method: 'PUT', body: payload });
    state.proxyGlobalSaving = false;
    if (res.status === 401) { location.reload(); return; }
    if (res.status === 200 && res.body?.ok) {
      if (state.proxiesData) state.proxiesData.global = res.body.global;
      say('全局健康探测与故障转移策略已保存，约 2 秒内热生效。');
    } else {
      say(res.body?.message || '保存全局策略失败，请检查参数范围。');
    }
    render();
  }

  function proxyEntries() {
    const d = state.proxiesData;
    if (!d) return [];
    const list = Array.isArray(d.slots) && d.slots.length ? d.slots : (Array.isArray(d.sites) ? d.sites : []);
    return list.map(x => ({
      ...x,
      slot: x.slot || '1',
      slotNum: x.slotNum || (x.slot && x.slot !== '1' ? Number(String(x.slot).replace(/^s/i, '')) || 2 : 1),
      primary: x.primary !== undefined ? Boolean(x.primary) : (!x.slot || x.slot === '1'),
      proxyKey: x.proxyKey || (x.slot && x.slot !== '1' ? `${x.siteId}:${x.slot}` : x.siteId),
    }));
  }
  function findProxyEntry(keyOrSite) {
    if (!keyOrSite) return null;
    const all = proxyEntries();
    return all.find(x => x.proxyKey === keyOrSite) || all.find(x => x.siteId === keyOrSite) || null;
  }
  function proxyLabelOf(item) {
    if (!item) return '';
    return item.primary ? `${item.siteId} · 主容器 #1` : `${item.siteId} · 独立容器 #${item.slotNum} (${item.slot})`;
  }

  async function saveProxySite({ reconnectActive = false } = {}) {
    const key = state.proxyEditingSite;
    const entry = findProxyEntry(key);
    if (!key || !entry || state.proxySaving) return;
    const d = syncProxyDraftFromForm();
    if (!d) return;
    if (!d.host && d.quickUrl.trim()) {
      const parsed = clientParseProxyLine(d.quickUrl.trim(), d.protocol);
      if (parsed) Object.assign(d, parsed);
    }
    if (!d.host || !d.port) {
      say('请填写代理主机地址与端口（或先粘贴代理串点击「解析填充」）。');
      return;
    }
    const body = {
      siteId: entry.siteId,
      slot: entry.slot,
      enabled: d.enabled,
      protocol: d.protocol,
      host: d.host,
      port: Number(d.port),
      username: d.username,
      clearPassword: d.clearPassword,
      failoverToDirect: d.failoverToDirect,
      autoRecover: d.autoRecover,
      dropDirectOnRecover: d.dropDirectOnRecover,
      forceDirect: d.forceDirect,
      note: d.note,
      reconnectActive,
    };
    if (d.password) body.password = d.password;
    state.proxySaving = true;
    render();
    const res = await req('/api/site/tech/proxies', { method: 'PUT', body, timeout: reconnectActive ? 60000 : 20000 });
    state.proxySaving = false;
    if (res.status === 401) { location.reload(); return; }
    if (res.status === 200 && res.body?.ok) {
      const syncInfo = res.body.openwaSync;
      let msg = `${proxyLabelOf(entry)} 静态住宅代理已保存`;
      if (reconnectActive && syncInfo?.restartedCount > 0) {
        msg += `，已重连 ${syncInfo.restartedCount} 个在线会话生效`;
        if (syncInfo.skippedInactive > 0) msg += `（跳过 ${syncInfo.skippedInactive} 个非在线老号）`;
      } else if (syncInfo && !syncInfo.ok && syncInfo.error) {
        msg += `（提示：${syncInfo.error}）`;
      } else if (syncInfo?.updatedCount > 0 && d.enabled) {
        msg += '；首次接入请点「重连在线会话生效」（不掉 QR）';
      } else {
        msg += '（热加载约 2 秒内生效）';
      }
      say(msg + '。');
      state.proxyEditingSite = '';
      state.proxyDraft = null;
      state.proxyTestResult = null;
      state.proxyShowPass = false;
      await Promise.all([loadProxies({ silent: true }), loadOverview({ silent: true })]);
    } else {
      say(res.body?.message || '保存代理配置失败，请检查地址与端口格式。');
      render();
    }
  }

  async function testProxyDraft() {
    const key = state.proxyEditingSite;
    const entry = findProxyEntry(key);
    if (!key || !entry || state.proxyTesting) return;
    const d = syncProxyDraftFromForm();
    if (!d) return;
    const payload = {
      siteId: entry.siteId,
      slot: entry.slot,
      protocol: d.protocol,
      host: d.host,
      port: d.port ? Number(d.port) : undefined,
      username: d.username,
      clearPassword: d.clearPassword,
      checkIp: true,
    };
    if (d.password) payload.password = d.password;
    if (!d.host && d.quickUrl.trim()) payload.proxyUrl = d.quickUrl.trim();
    state.proxyTesting = true;
    state.proxyTestResult = null;
    render();
    const res = await req('/api/site/tech/proxies/test', { method: 'POST', body: payload, timeout: 25000 });
    state.proxyTesting = false;
    state.proxyTestResult = res.status === 200 && res.body ? res.body : { ok: false, error: '探测请求失败或超时' };
    render();
  }

  async function runProxyAction(keyOrSite, action, extra = {}) {
    const entry = findProxyEntry(keyOrSite);
    if (!entry || state.proxyApplying) return;
    const lbl = proxyLabelOf(entry);
    state.proxyApplying = `${entry.proxyKey}:${action}`;
    render();
    const res = await req('/api/site/tech/proxies/apply', {
      method: 'POST',
      body: { siteId: entry.siteId, slot: entry.slot, action, ...extra },
      timeout: action === 'reconnect_sessions' || extra.reconnectActive ? 60000 : 20000,
    });
    state.proxyApplying = '';
    if (res.status === 401) { location.reload(); return; }
    if (res.status === 200 && res.body?.ok) {
      const si = res.body.openwaSync;
      if (action === 'drop_direct_tunnels') {
        say(res.body.message || `已向 ${lbl} 下发断开旧直连隧道指令。`);
      } else if (action === 'clear_proxy') {
        say(`已${extra.remove ? '移除' : '停用'} ${lbl} 静态住宅代理，切回机房直连。`);
        if (state.proxyEditingSite === entry.proxyKey) { state.proxyEditingSite = ''; state.proxyDraft = null; state.proxyTestResult = null; }
      } else if (action === 'reconnect_sessions') {
        const rs = si?.restartedCount || 0, sk = si?.skippedInactive || 0;
        say(rs > 0
          ? `${lbl} 已绑定并重连 ${rs} 个在线会话${sk > 0 ? `（跳过 ${sk} 个非在线老号）` : ''}，保留登录态无需重扫 QR。`
          : `${lbl} 代理绑定已同步（当前无在线会话需要重启${sk > 0 ? `，已跳过 ${sk} 个待重连老号` : ''}）。`);
      } else {
        say(`${lbl} OpenWA 代理绑定已同步。`);
      }
      await Promise.all([loadProxies({ silent: true }), loadOverview({ silent: true })]);
    } else {
      say(res.body?.openwaSync?.error || res.body?.message || res.body?.error || '执行操作失败，请稍后重试。');
      render();
    }
  }

  async function toggleProxyForceDirect(siteItem) {
    if (!siteItem?.config || state.proxyApplying) return;
    const nextForce = !siteItem.config.forceDirect;
    const pKey = siteItem.proxyKey || siteItem.siteId;
    const lbl = proxyLabelOf(siteItem);
    state.proxyApplying = `${pKey}:toggle`;
    render();
    const res = await req('/api/site/tech/proxies', {
      method: 'PUT',
      body: { siteId: siteItem.siteId, slot: siteItem.slot || '1', forceDirect: nextForce, syncOpenwa: false },
    });
    state.proxyApplying = '';
    if (res.status === 200 && res.body?.ok) {
      say(nextForce ? `${lbl} 已临时切回机房 IP（保留代理配置）。` : `${lbl} 已恢复使用静态住宅代理。`);
      await Promise.all([loadProxies({ silent: true }), loadOverview({ silent: true })]);
    } else {
      say(res.body?.message || '切换失败，请重试。');
      render();
    }
  }

  function openwaOpsProxyCell(s) {
    const p = s.proxy;
    if (!p || !p.enabled) {
      return `<div class="tech-px-cell"><span class="fid-master-badge is-muted">机房直连</span><button type="button" class="fid-btn slim tech-px-linkbtn" data-tech="proxyGoto" data-id="${esc(s.siteId)}">配置</button></div>`;
    }
    if (p.forceDirect) {
      return `<div class="tech-px-cell"><span class="fid-master-badge is-warn" title="已手动临时切回机房直连">临时直连</span><button type="button" class="fid-btn slim tech-px-linkbtn" data-tech="proxyGoto" data-id="${esc(s.siteId)}">管理</button></div>`;
    }
    if (p.activeMode === 'fallback_direct') {
      return `<div class="tech-px-cell"><span class="fid-master-badge is-danger" title="${esc(p.lastError || '静态住宅代理失效，已自动退回机房 IP')}">已退回机房</span><button type="button" class="fid-btn slim tech-px-linkbtn" data-tech="proxyGoto" data-id="${esc(s.siteId)}">排查</button></div>`;
    }
    const label = p.egressIp ? `住宅 ${p.egressIp}` : `住宅 · ${p.protocol}`;
    const tip = `${p.protocol}://${p.host}:${p.port}${p.lastLatencyMs ? ` · ${p.lastLatencyMs}ms` : ''}`;
    return `<div class="tech-px-cell"><span class="fid-master-badge is-on" title="${esc(tip)}">${esc(label)}</span><button type="button" class="fid-btn slim tech-px-linkbtn" data-tech="proxyGoto" data-id="${esc(s.siteId)}">管理</button></div>`;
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
        <p class="fid-master-quiet">保存后实时下发全站所有员工聊天框「AI 改写」功能；文案中的「默认英文名 XXX」或 <code>{{REP_NAME}}</code> 会在员工使用时自动替换为各子站顶部设置的对外英文名。</p>
      </form>`,
      `<button type="button" class="fid-btn" data-tech="close">取消</button><button type="submit" form="tech-persona-form" class="fid-btn blue">${isEdit ? '保存修改' : '添加并同步全站'}</button>`);
    $('#tech-persona-form [name="name"]')?.focus();
  }

  function providerPanelHTML() {
    const pc = state.data?.providerConfig || {};
    const pd = state.providerDraft || cloneProviderConfig(pc);
    const tPreset = TEXT_PROVIDERS.find(p => p.id === pd.text.provider) || TEXT_PROVIDERS[TEXT_PROVIDERS.length - 1];
    const fPreset = FALLBACK_PROVIDERS_UI.find(p => p.id === pd.fallback.provider) || FALLBACK_PROVIDERS_UI[0];
    const vPreset = VOICE_PROVIDERS_UI.find(p => p.id === pd.voice.provider) || VOICE_PROVIDERS_UI[0];
    const fbEnabled = Boolean(pd.fallback.provider);
    const voiceEnabled = Boolean(pd.voice.provider);
    const circuit = pc.circuit || {};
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
      const tr = testRes.text || {}, fr = testRes.fallback || {}, vr = testRes.voice || {};
      const tLine = tr.skipped ? ''
        : tr.ok
          ? `<div class="tech-test-line is-ok"><strong>主文本模型</strong>：HTTP ${tr.status || 200} · ${fmtNum(tr.ms)} ms · 译文样例 <code>${esc(tr.sample || 'OK')}</code></div>`
          : `<div class="tech-test-line is-err"><strong>主文本模型</strong>：失败${tr.status ? `（HTTP ${tr.status}${tr.ms ? ` · ${fmtNum(tr.ms)} ms` : ''}）` : ''} · ${esc(tr.error || '未知错误')}</div>`;
      const fLine = fr.skipped
        ? (fr.detail ? `<div class="tech-test-line is-muted"><strong>备用文本通道</strong>：${esc(fr.detail)}</div>` : '')
        : fr.ok
          ? `<div class="tech-test-line is-ok"><strong>备用文本通道</strong>：HTTP ${fr.status || 200} · ${fmtNum(fr.ms)} ms · 译文样例 <code>${esc(fr.sample || 'OK')}</code></div>`
          : `<div class="tech-test-line is-err"><strong>备用文本通道</strong>：失败${fr.status ? `（HTTP ${fr.status}${fr.ms ? ` · ${fmtNum(fr.ms)} ms` : ''}）` : ''} · ${esc(fr.error || '未知错误')}</div>`;
      const vLine = vr.skipped
        ? (vr.detail ? `<div class="tech-test-line is-muted"><strong>语音转写</strong>：${esc(vr.detail)}</div>` : '')
        : vr.ok
          ? `<div class="tech-test-line is-ok"><strong>语音转写</strong>：HTTP ${vr.status || 200} · ${fmtNum(vr.ms)} ms · 连通正常</div>`
          : `<div class="tech-test-line is-err"><strong>语音转写</strong>：失败${vr.status ? `（HTTP ${vr.status}${vr.ms ? ` · ${fmtNum(vr.ms)} ms` : ''}）` : ''} · ${esc(vr.error || '未知错误')}</div>`;
      const dLine = testRes.degraded
        ? '<div class="tech-test-line is-warn"><strong>自动降级可用</strong>：主通道当前异常，但备用通道连通正常，线上翻译/改写将自动切至备用通道保底。</div>'
        : '';
      const bannerCls = testRes.ok ? 'is-ok' : (testRes.degraded ? 'is-warn' : 'is-err');
      testBanner = `<div class="tech-test-banner ${bannerCls}">${tLine}${fLine}${vLine}${dLine}</div>`;
    }
    const fbBadge = pc.fallback?.configured
      ? (circuit.open
          ? `<span class="fid-master-badge is-warn">当前已接管（${Math.max(1, Math.ceil((circuit.retryInMs || 0) / 1000))}s 后探活主通道）</span>`
          : '<span class="fid-master-badge is-on">已就绪 · 自动降级</span>')
      : (pc.fallback?.enabled
          ? `<span class="fid-master-badge is-danger">异常：${esc(pc.fallback.reason || '未完成')}</span>`
          : '<span class="fid-master-badge is-muted">未启用</span>');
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
        <div class="tech-provider-col is-fallback">
          <div class="tech-provider-col-head">
            <strong>备用文本通道（主通道超时 / 503 / 429 自动降级 + 3 分钟短熔断探活）</strong>
            ${fbBadge}
          </div>
          <div class="tech-params-row">
            <label class="field">备用服务商
              <select class="fid-select" name="fallbackProvider">
                ${FALLBACK_PROVIDERS_UI.map(p => `<option value="${esc(p.id)}" ${pd.fallback.provider === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
              </select>
            </label>
            <label class="field">备用模型名称 ${fPreset.modelHint ? `<small class="tech-field-hint">建议：${esc(fPreset.modelHint)}</small>` : ''}
              <input class="fid-input" type="text" name="fallbackModel" maxlength="160" spellcheck="false" value="${esc(pd.fallback.model)}" placeholder="${esc(fPreset.modelHint || '启用后填写模型 ID，如 gpt-6.2-sol')}" ${fbEnabled ? '' : 'disabled'}>
            </label>
          </div>
          <div class="tech-params-row">
            <label class="field">备用接口地址 Base URL ${fPreset.baseUrl ? `<small class="tech-field-hint">留空默认：${esc(fPreset.baseUrl)}</small>` : ''}
              <input class="fid-input" type="url" name="fallbackBaseUrl" maxlength="300" spellcheck="false" value="${esc(pd.fallback.baseUrl)}" placeholder="${esc(fPreset.baseUrl || 'https://api.openai.com/v1')}" ${fbEnabled ? '' : 'disabled'}>
            </label>
            <label class="field">备用 API Key ${pc.fallback?.hasKey && !pd.fallback.sameKey ? `<small class="tech-field-hint">当前已存：<code>${esc(pc.fallback.keyHint)}</code>（留空保持不变）</small>` : ''}
              <div class="tech-secret-wrap">
                <input class="fid-input" type="${state.showFallbackKey ? 'text' : 'password'}" name="fallbackApiKey" maxlength="512" autocomplete="new-password" spellcheck="false" value="${esc(pd.fallback.sameKey ? '' : pd.fallback.apiKey)}" placeholder="${!fbEnabled ? '已停用备用通道' : pd.fallback.sameKey ? '已勾选与主文本模型共用 Key' : (pc.fallback?.hasKey ? '留空保持当前备用 Key，或粘贴新 Key 覆盖' : '粘贴备用 API Key（如 sk-proj-...）')}" ${!fbEnabled || pd.fallback.sameKey ? 'disabled' : ''}>
                <button type="button" class="fid-btn slim" data-tech="toggleFallbackKey" ${!fbEnabled || pd.fallback.sameKey ? 'disabled' : ''}>${state.showFallbackKey ? '隐藏' : '显示'}</button>
              </div>
            </label>
          </div>
          <label class="tech-check-inline">
            <input type="checkbox" name="fallbackSameKey" ${pd.fallback.sameKey ? 'checked' : ''} ${fbEnabled ? '' : 'disabled'}>
            <span>与主文本模型共用同一 API Key（仅适用于同平台切换备用模型，如 Gemini 切 Flash）</span>
          </label>
          <div class="tech-params-row tech-params-row-4">
            <label class="field">推理强度
              <select class="fid-select" name="fallbackReasoning" ${fbEnabled ? '' : 'disabled'}>
                ${REASONING_OPTS.map(([val, lbl]) => `<option value="${esc(val)}" ${pd.fallback.reasoning === val ? 'selected' : ''}>${esc(lbl)}</option>`).join('')}
              </select>
            </label>
            <label class="field">Token 上限字段
              <select class="fid-select" name="fallbackLimitField" ${fbEnabled ? '' : 'disabled'}>
                ${LIMIT_FIELD_OPTS.map(([val, lbl]) => `<option value="${esc(val)}" ${pd.fallback.limitField === val ? 'selected' : ''}>${esc(lbl)}</option>`).join('')}
              </select>
            </label>
            <label class="field">最大输出 Token
              <input class="fid-input" type="number" name="fallbackMaxTokens" min="256" max="32768" step="64" value="${esc(pd.fallback.maxOutputTokens)}" placeholder="4096" ${fbEnabled ? '' : 'disabled'}>
            </label>
            <label class="field">请求超时（ms）
              <input class="fid-input" type="number" name="fallbackTimeoutMs" min="5000" max="120000" step="1000" value="${esc(pd.fallback.timeoutMs)}" placeholder="30000" ${fbEnabled ? '' : 'disabled'}>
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
    const textAi = d.ai?.text || {}, fbAi = d.ai?.fallback || {}, circuitAi = d.ai?.circuit || {}, voiceAi = d.ai?.voice || {};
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
      <div class="ms-kpi-card${textAi.configured ? (circuitAi.open ? ' is-warn' : '') : ' is-danger'}">
        <span class="ms-kpi-label">文本模型接入${fbAi.configured ? (circuitAi.open ? ' · 已降级备用' : ' · 含备用') : ''}</span>
        <strong class="ms-kpi-val tech-kpi-sm">${esc(textAi.configured ? textAi.provider : '未配置')}</strong>
        <span class="ms-kpi-sub">${esc(textAi.configured ? `${textAi.model}${textAi.reasoning ? ` · ${textAi.reasoning}` : ''}${fbAi.configured ? ` ｜ 备：${fbAi.model}` : ''}` : `原因：${textAi.reason || '未连接'}`)}</span>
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
        <div class="ms-card-title"><h2>${icon('Sparkles')}全站通用 AI 人设库</h2><span>统一维护后全员子站实时同步；各子站顶部配置的「对外英文名」会自动替换方案 B 人设里的默认英文名</span></div>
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
    const patchText = eff?.isPatchedImage ? `CTWA 补丁 (${eff.patchVersion || 'ctwa-referral-v4'})` : '官方原版镜像';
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
        <span>当前基线：<strong>${esc(m.pinnedTag || 'v0.36.0')}</strong></span>
        <span>补丁版本：<code>${esc(m.patchVersion || 'ctwa-referral-v4')}</code></span>
        <span>配置镜像：<code>${esc(m.configuredImage || 'wa-scrm-openwa:0.36.0-ctwa')}</code></span>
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
      const slotCnt = Number(s.slotCount) || 1;
      const maxSlots = Number(s.maxSlots) || 2;
      const slotCell = `<div class="tech-px-cell"><span class="fid-master-badge ${slotCnt > 1 ? 'is-info' : 'is-muted'}">${slotCnt} / ${maxSlots} 容器</span><button type="button" class="fid-btn slim tech-px-linkbtn" data-tech="opsQuotaEdit" data-id="${esc(s.siteId)}" data-cur="${maxSlots}">配额</button></div>`;
      return `<tr>
        <td><strong><code>${esc(s.siteId)}</code></strong>${s.disabled ? ' <span class="fid-master-badge is-muted">已封存</span>' : ''}</td>
        <td>${wsBadge(s.workspaceState)}</td>
        <td>${waBadge(s)}</td>
        <td>${slotCell}</td>
        <td>${openwaOpsProxyCell(s)}</td>
        <td>${s.accountCount > 0 ? `${s.onlineAccounts ?? (s.waStatus === 'online' ? s.accountCount : 0)} / ${s.accountCount}` : '0'}</td>
        <td>${syncCell}</td>
        <td>${fmtNum(s.seenMessages)}</td>
        <td>${fmtNum(s.eventCount)}</td>
        <td>${fmtBytes(s.siteDbBytes)} / ${fmtBytes(s.waDbBytes)}</td>
      </tr>`;
    }).join('');

    // Card 1: Container Quota telemetry (sites + total isolated OpenWA containers)
    const openwaRoom = ops.openwaRoom || null;
    const quotaMax = room ? Math.max(1, Number(room.max) || 0) : Math.max(1, sites.length);
    const quotaUsed = room ? Math.max(0, Number(room.running) || 0) : sites.length;
    const quotaFree = room ? Math.max(0, quotaMax - quotaUsed) : 0;
    const quotaPct = room ? Math.min(100, Math.round((quotaUsed / quotaMax) * 100)) : 100;
    const openwaSub = openwaRoom ? `OpenWA 总容器 ${openwaRoom.runningOpenwa}/${openwaRoom.maxOpenwa}` : '';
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
            <span class="tech-viz-sub">${room ? (openwaSub ? esc(openwaSub) : (room.canStart ? `空闲 ${quotaFree} 槽可立即扩容` : '配额或内存已近上限')) : '未接入自动编排器'}</span>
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
      <div class="fid-table-scroll"><table class="fid-table fid-master-table tech-ops-table">
        <thead><tr><th>子站 ID</th><th>容器状态</th><th>WA 状态</th><th>独立容器 / 配额</th><th>出口通道</th><th>绑定号</th><th>全量历史回填进度</th><th>已同步消息</th><th>事件队列</th><th>业务库 / WA库</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="10" class="fid-master-quiet">暂无子站</td></tr>'}</tbody>
      </table></div>
    </section>
    ${openwaMonitorHTML()}`;
  }

  function emailTabHTML() {
    if (state.emailLoading && !state.emailData) {
      return '<p class="fid-master-note">正在读取各店铺 Cloudflare 邮件通道与入站配置…</p>';
    }
    const d = state.emailData || {
      global: { defaultPrefix: 'support', useAgentEnglishName: true, allowAgentPrefixOverride: true, publicBaseUrl: 'https://scrm.lunhuiyan.com' },
      inbound: { url: 'https://scrm.lunhuiyan.com/api/email/inbound', hasSecret: false, secretTail: '' },
      channels: [],
      dns: {},
    };
    const g = d.global || {};
    const inb = d.inbound || {};
    const list = d.channels || [];
    const dnsMap = d.dns || {};
    const enabledCnt = list.filter(x => x.enabled).length;
    const inboundReadyCnt = list.filter(x => dnsMap[x.emailDomain]?.inboundReady).length;
    const dnsChecked = Object.keys(dnsMap).length > 0;
    const ed = state.emailDraft;
    const editingRow = ed ? list.find(x => x.storeId === ed.storeId) : null;

    const dnsPill = (dom) => {
      const info = dnsMap[dom];
      if (!info) return '<span class="tech-px-muted">未检测</span>';
      const outTag = info.outboundReady ? '<span class="tech-em-tag is-ok">发信 DNS ✓</span>' : '<span class="tech-em-tag is-warn">缺 cf-bounce</span>';
      const inTag = info.inboundReady ? '<span class="tech-em-tag is-ok">收信 MX ✓</span>' : '<span class="tech-em-tag is-warn">待开 Routing</span>';
      const dmTag = info.dmarcPolicy ? `<span class="tech-em-tag">DMARC:${esc(info.dmarcPolicy)}</span>` : '';
      return `<div class="tech-em-dns-pills">${outTag}${inTag}${dmTag}</div>`;
    };

    const editorHtml = (ed && editingRow) ? `
      <div class="ms-card tech-em-editor" style="margin-top:14px">
        <div class="ms-card-head">
          <div class="ms-card-title">
            <h2>${icon('Mail')}配置店铺邮件通道 · ${esc(ed.storeId)}（${esc(editingRow.storeDomain)}）</h2>
            <span>各域名独立保存所属 Cloudflare 账号的 Account ID 与 API Token（<code>0600</code> 落盘，零明文回传）</span>
          </div>
          <button type="button" class="button small" data-tech="emailCloseEdit">收起</button>
        </div>
        <form id="tech-email-store-form" class="tech-px-form">
          <div class="tech-px-grid">
            <label class="tech-px-field">
              <span>发件根域名</span>
              <input name="emailDomain" type="text" value="${esc(ed.emailDomain)}" placeholder="dalhoben.com" required>
            </label>
            <label class="tech-px-field">
              <span>CF 账号备注（如：芒果 / 主账号）</span>
              <input name="cfAccountLabel" type="text" value="${esc(ed.cfAccountLabel)}" maxlength="60" placeholder="便于区分 6 个独立 CF 账号">
            </label>
            <label class="tech-px-field">
              <span>Cloudflare Account ID ${editingRow.hasAccountId ? `(已存 ${esc(editingRow.accountIdTail)}，留空保持不变)` : ''}</span>
              <input name="accountId" type="text" value="${esc(ed.accountId)}" autocomplete="off" placeholder="${editingRow.hasAccountId ? '留空沿用已保存 ID' : '32 位十六进制 Account ID'}">
            </label>
            <label class="tech-px-field">
              <span>Cloudflare API Token（Email Sending: Write）${editingRow.hasApiToken ? `(已存 ${esc(editingRow.apiTokenTail)}，留空保持)` : ''}</span>
              <div style="display:flex;gap:6px">
                <input name="apiToken" type="${state.emailShowToken ? 'text' : 'password'}" value="${esc(ed.apiToken)}" autocomplete="new-password" placeholder="${editingRow.hasApiToken ? '留空沿用已保存 Token' : '粘贴该账号的 API Token'}" style="flex:1">
                <button type="button" class="button small" data-tech="emailToggleToken">${state.emailShowToken ? '隐藏' : '显示'}</button>
              </div>
            </label>
            <label class="tech-px-field">
              <span>默认发件前缀（未设英文名时使用）</span>
              <input name="fromPrefix" type="text" value="${esc(ed.fromPrefix)}" maxlength="40" placeholder="support 或 jessica">
            </label>
            <label class="tech-px-field">
              <span>默认发件品牌名</span>
              <input name="fromName" type="text" value="${esc(ed.fromName)}" maxlength="80" placeholder="如 Dalhoben">
            </label>
            <label class="tech-px-field">
              <span>客服英文名替换策略</span>
              <select name="useAgentEnglishName">
                <option value="inherit"${ed.useAgentEnglishName === 'inherit' ? ' selected' : ''}>跟随全局（当前：${g.useAgentEnglishName ? '自动替换为英文名' : '固定默认前缀'}）</option>
                <option value="on"${ed.useAgentEnglishName === 'on' ? ' selected' : ''}>开启（如 jessica@${esc(ed.emailDomain)}）</option>
                <option value="off"${ed.useAgentEnglishName === 'off' ? ' selected' : ''}>关闭（固定 ${esc(ed.fromPrefix || 'support')}@${esc(ed.emailDomain)}）</option>
              </select>
            </label>
            <label class="tech-px-field">
              <span>可选 Reply-To 覆盖（留空则与发件地址一致）</span>
              <input name="replyTo" type="email" value="${esc(ed.replyTo)}" placeholder="留空自动回收到发件人">
            </label>
          </div>
          <label class="tech-px-field" style="margin-top:8px">
            <span>备注</span>
            <input name="note" type="text" value="${esc(ed.note)}" maxlength="160" placeholder="例如：已在 CF 开启 Catch-All Worker">
          </label>
          <div class="tech-px-checks" style="margin-top:10px;display:flex;gap:16px;flex-wrap:wrap">
            <label><input type="checkbox" name="enabled"${ed.enabled ? ' checked' : ''}> 启用该店铺 Cloudflare 直发</label>
            ${editingRow.hasAccountId ? '<label><input type="checkbox" name="clearAccountId"> 清除已存 Account ID</label>' : ''}
            ${editingRow.hasApiToken ? '<label><input type="checkbox" name="clearApiToken"> 清除已存 Token</label>' : ''}
          </div>
          <div class="tech-em-test-row" style="margin-top:12px">
            <input name="testTo" type="email" value="${esc(ed.testTo)}" placeholder="可选：输入接收测试信的邮箱（留空仅校验 Token 与 DNS）" style="max-width:380px;flex:1">
            <button type="button" class="button small" data-tech="emailTest"${state.emailTesting ? ' disabled' : ''}>${state.emailTesting ? '检测中…' : '验证 Token / 发测试信'}</button>
            <button type="submit" class="button primary small"${state.emailSaving ? ' disabled' : ''}>${state.emailSaving ? '保存中…' : '保存通道配置'}</button>
            ${editingRow.configured ? `<button type="button" class="button small danger" data-tech="emailRemove" data-id="${esc(ed.storeId)}">清空凭据</button>` : ''}
          </div>
          ${state.emailTestResult ? `<div class="tech-em-test-res ${state.emailTestResult.ok ? 'is-ok' : 'is-err'}">
            <strong>${state.emailTestResult.ok ? '✅ 检测通过' : '❌ 检测失败'}</strong>
            <span>${esc(state.emailTestResult.ok ? (state.emailTestResult.send ? `测试信已发出（id=${state.emailTestResult.send.providerMessageId || 'ok'}）` : `Token 状态：${state.emailTestResult.verify?.tokenStatus || 'active'}`) : (state.emailTestResult.error || '未知错误'))}</span>
          </div>` : ''}
        </form>
      </div>` : '';

    return `
      <div class="tech-em-kpis">
        <div class="tech-em-kpi"><small>已启用发信店铺</small><strong>${enabledCnt} / ${list.length}</strong><span>每域名支持独立 CF 账号</span></div>
        <div class="tech-em-kpi"><small>默认发件前缀</small><strong>${esc(g.defaultPrefix || 'support')}@</strong><span>${g.useAgentEnglishName ? '自动替换为客服英文名' : '固定默认前缀'}</span></div>
        <div class="tech-em-kpi"><small>入站 Webhook 密钥</small><strong>${inb.hasSecret ? '已配置' : '待生成'}</strong><span>${inb.hasSecret ? esc(inb.secretTail) : '用于 CF Email Worker HMAC 验签'}</span></div>
        <div class="tech-em-kpi"><small>收信根域 MX 就绪</small><strong>${dnsChecked ? `${inboundReadyCnt} / ${list.length}` : '待检测'}</strong><span>点击「一键检测 DNS」实时核验</span></div>
      </div>

      <div class="ms-card" style="margin-top:14px">
        <div class="ms-card-head">
          <div class="ms-card-title">
            <h2>${icon('Mail')}7 站 Cloudflare 邮件通道（多账号独立隔离）</h2>
            <span>直接调用 Cloudflare Email Sending REST API，不经第三方 SMTP、不修改 WordPress 独立站</span>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button type="button" class="button small" data-tech="emailCheckDns"${state.emailDnsLoading ? ' disabled' : ''}>${state.emailDnsLoading ? 'DNS 检测中…' : '一键检测 DNS'}</button>
            <button type="button" class="button small" data-tech="emailToggleWorker">${state.emailWorkerOpen ? '收起 Worker 脚本' : '获取收信 Worker 脚本'}</button>
          </div>
        </div>
        <div class="ms-table-wrap">
          <table class="ms-table tech-em-table">
            <thead><tr>
              <th>店铺</th><th>发件域名</th><th>归属客服</th><th>CF 账号 / Token</th><th>默认发件人 / 英文名</th><th>DNS 状态</th><th>状态</th><th>操作</th>
            </tr></thead>
            <tbody>
              ${list.map(ch => `<tr>
                <td><strong>${esc(ch.storeId)}</strong></td>
                <td><code>${esc(ch.emailDomain)}</code>${ch.storeDomain !== ch.emailDomain ? `<div class="tech-px-muted">站域 ${esc(ch.storeDomain)}</div>` : ''}</td>
                <td>${esc(ch.mediaBuyerLabel || ch.assignedSite || '—')}</td>
                <td>
                  ${ch.cfAccountLabel ? `<div><strong>${esc(ch.cfAccountLabel)}</strong></div>` : ''}
                  <span class="tech-px-muted">${ch.hasAccountId ? `ID ${esc(ch.accountIdTail)}` : '未填 ID'} · ${ch.hasApiToken ? `Token ${esc(ch.apiTokenTail)}` : '未填 Token'}</span>
                </td>
                <td>
                  <code>${esc(ch.defaultFromEmail)}</code>
                  <div class="tech-px-muted">${ch.effectiveUseEnglish ? '优先替换为英文名@' : '固定前缀'}</div>
                </td>
                <td>${dnsPill(ch.emailDomain)}</td>
                <td>
                  ${ch.enabled
                    ? '<span class="tech-em-tag is-ok">已启用</span>'
                    : ch.configured
                      ? '<span class="tech-em-tag is-warn">已存未启</span>'
                      : '<span class="tech-em-tag">未配置</span>'}
                  ${ch.lastTestOk === false ? `<div class="tech-px-muted" style="color:#b91c1c" title="${esc(ch.lastTestError || '')}">上次测试失败</div>` : ''}
                </td>
                <td>
                  <button type="button" class="button small" data-tech="emailEdit" data-id="${esc(ch.storeId)}">${state.emailEditingStore === ch.storeId ? '收起' : '配置'}</button>
                </td>
              </tr>`).join('')}
            </tbody>
          </table>
        </div>
      </div>

      ${editorHtml}

      <div class="ms-card" style="margin-top:14px">
        <div class="ms-card-head">
          <div class="ms-card-title">
            <h2>${icon('ShieldCheck')}入站收信 Webhook 与全局英文名策略</h2>
            <span>Tech 角色仅可管理通道凭据与 DNS，访问任何客户邮件正文接口硬返回 <code>403</code></span>
          </div>
        </div>
        <div class="tech-em-inbound-box">
          <div>
            <strong>入站 Webhook URL（填入 Worker <code>SCRM_INBOUND_URL</code>）</strong>
            <div style="display:flex;gap:8px;align-items:center;margin-top:4px;flex-wrap:wrap">
              <code>${esc(inb.url)}</code>
              <button type="button" class="button small" data-tech="emailCopyInboundUrl">复制 URL</button>
              <button type="button" class="button small" data-tech="emailRotateSecret"${state.emailRotatingSecret ? ' disabled' : ''}>${state.emailRotatingSecret ? '生成中…' : (inb.hasSecret ? '轮换入站密钥' : '生成入站密钥')}</button>
            </div>
            ${state.emailRevealedSecret ? `<div class="tech-em-secret-once">
              <strong>⚠️ 一次性显示（请立即复制到 CF Worker <code>SCRM_EMAIL_SECRET</code>，刷新后不再显示）：</strong>
              <div style="display:flex;gap:8px;align-items:center;margin-top:6px;flex-wrap:wrap">
                <code>${esc(state.emailRevealedSecret)}</code>
                <button type="button" class="button small primary" data-tech="emailCopySecret">复制密钥</button>
                <button type="button" class="button small" data-tech="emailHideSecret">我已保存</button>
              </div>
            </div>` : ''}
          </div>
          <p class="tech-px-muted" style="margin:8px 0 0">提示：开启「客服英文名发件前缀」（如 <code>jessica@dalhoben.com</code>）后，请在 Cloudflare <strong>Email → Email Routing → Routing rules</strong> 将 <strong>Catch-All</strong> 绑定到该 Worker，确保发给任意英文名的回信都能实时入库。</p>
        </div>

        ${state.emailWorkerOpen ? `<div class="tech-em-worker-box" style="margin-top:12px">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
            <strong>integrations/cf-email-worker/worker.js（零 npm 依赖，直接粘贴部署）</strong>
            <button type="button" class="button small primary" data-tech="emailCopyWorker">一键复制脚本</button>
          </div>
          <textarea readonly rows="10" style="width:100%;font-family:monospace;font-size:11px;padding:8px;border-radius:8px;border:1px solid #cbd5e1;background:#0f172a;color:#e2e8f0">${esc(state.emailWorkerScript || '正在读取脚本…')}</textarea>
        </div>` : ''}

        <form id="tech-email-global-form" class="tech-px-form" style="margin-top:14px;padding-top:12px;border-top:1px solid var(--line, #e2e8f0)">
          <div class="tech-px-grid">
            <label class="tech-px-field">
              <span>全局默认发件前缀</span>
              <input name="defaultPrefix" type="text" value="${esc(g.defaultPrefix || 'support')}" maxlength="40" required>
            </label>
            <label class="tech-px-field">
              <span>SCRM 公网基准地址（用于退订链接与 Worker URL）</span>
              <input name="publicBaseUrl" type="url" value="${esc(g.publicBaseUrl || 'https://scrm.lunhuiyan.com')}" required>
            </label>
          </div>
          <div style="display:flex;gap:18px;flex-wrap:wrap;margin:10px 0">
            <label><input type="checkbox" name="useAgentEnglishName"${g.useAgentEnglishName !== false ? ' checked' : ''}> 默认将 <code>support@</code> 自动替换为客服顶部设置的「对外英文名」</label>
            <label><input type="checkbox" name="allowAgentPrefixOverride"${g.allowAgentPrefixOverride !== false ? ' checked' : ''}> 允许客服在写信框内手动切换 / 自定义英文名前缀</label>
            <label><input type="checkbox" name="includeUnsubscribeFooter"${g.includeUnsubscribeFooter === true ? ' checked' : ''}> 附带 RFC 8058 退订头与页脚（开启后易被 Gmail 归入「推广」，1v1 客服跟进建议关闭）</label>
          </div>
          <button type="submit" class="button small primary"${state.emailGlobalSaving ? ' disabled' : ''}>${state.emailGlobalSaving ? '保存中…' : '保存全局策略'}</button>
        </form>
      </div>
    `;
  }

  function proxiesTabHTML() {
    if (state.proxiesLoading && !state.proxiesData) {
      return '<p class="fid-master-note">正在读取各子站出口代理配置与实时探活状态…</p>';
    }
    const d = state.proxiesData || { global: { probeIntervalSec: 30, probeTimeoutMs: 8000, failThreshold: 2, recoverThreshold: 3, probeHost: 'web.whatsapp.com', probePort: 443, ipCheckIntervalSec: 600 }, sites: [], slots: [], datacenterIp: null, relayPort: 18080 };
    const g = d.global || {};
    const sites = proxyEntries();
    const enabledSites = sites.filter(s => s.config?.enabled);
    const liveProxySites = enabledSites.filter(s => !s.config.forceDirect && (s.runtime?.activeMode || 'proxy') === 'proxy');
    const fallbackSites = enabledSites.filter(s => !s.config.forceDirect && s.runtime?.activeMode === 'fallback_direct');
    const pendingBindSites = sites.filter(s => s.needsReconnect);
    const evLabel = kind => ({
      failover_to_direct: ['自动退回机房', 'danger'],
      recovered_to_proxy: ['恢复住宅 IP', 'on'],
      config_applied: ['应用配置', 'info'],
      mode_direct: ['切回直连', 'muted'],
      drop_direct_tunnels: ['断开旧直连', 'warn'],
    }[kind] || [kind, 'muted']);

    const siteCards = sites.map(item => {
      const sid = item.siteId;
      const pKey = item.proxyKey || sid;
      const slotTagHtml = item.primary
        ? '<span class="tech-px-slot-tag">主容器 #1</span>'
        : `<span class="tech-px-slot-tag">独立容器 #${item.slotNum} (${esc(item.slot)})</span>`;
      const cfg = item.config;
      const rt = item.runtime;
      const ow = item.openwa || { sessions: [] };
      const isEdit = state.proxyEditingSite === pKey;
      const busy = Boolean(state.proxyApplying && state.proxyApplying.startsWith(`${pKey}:`));
      const activeSessCnt = (ow.sessions || []).filter(x => x.active).length;
      const boundSessCnt = (ow.sessions || []).filter(x => x.boundToRelay).length;
      const totalSessCnt = (ow.sessions || []).length;

      let statusBadge = '<span class="fid-master-badge is-muted">机房直连（未配置）</span>';
      let cardTone = '';
      if (cfg && !cfg.enabled) {
        statusBadge = '<span class="fid-master-badge is-muted">已停用 · 机房直连</span>';
      } else if (cfg?.enabled && cfg.forceDirect) {
        statusBadge = '<span class="fid-master-badge is-warn">手动临时直连</span>';
        cardTone = ' is-warn';
      } else if (cfg?.enabled && rt?.activeMode === 'fallback_direct') {
        statusBadge = '<span class="fid-master-badge is-danger"><span class="fid-master-dot danger"></span>代理失效 · 已自动退回机房 IP</span>';
        cardTone = ' is-danger';
      } else if (cfg?.enabled && item.needsReconnect) {
        statusBadge = '<span class="fid-master-badge is-warn">已保存 · 待重连在线会话生效</span>';
        cardTone = ' is-warn';
      } else if (cfg?.enabled) {
        const ipTxt = rt?.egressIp ? ` · 出口 ${rt.egressIp}` : '';
        const msTxt = rt?.lastLatencyMs ? ` (${rt.lastLatencyMs}ms)` : '';
        statusBadge = `<span class="fid-master-badge is-on"><span class="fid-master-dot on"></span>静态住宅 IP 运行中${esc(ipTxt)}${esc(msTxt)}</span>`;
        cardTone = ' is-on';
      }

      const metaBits = [];
      metaBits.push(`<span>中继：<code>:${esc(item.relayPort || d.relayPort || 18080)}</code></span>`);
      if (cfg) {
        metaBits.push(`<span>上游：<code>${esc(cfg.maskedEndpoint || `${cfg.protocol}://${cfg.host}:${cfg.port}`)}</code></span>`);
        if (cfg.failoverToDirect !== false) metaBits.push('<span>失效自动退回：<strong>开</strong></span>');
        else metaBits.push('<span class="tech-px-warn-txt">失效自动退回：<strong>关（严格模式）</strong></span>');
        if (cfg.autoRecover !== false) metaBits.push(`<span>自动恢复：<strong>开</strong>${cfg.dropDirectOnRecover ? '（强制断直连）' : ''}</span>`);
        if (cfg.note) metaBits.push(`<span>备注：${esc(cfg.note)}</span>`);
      } else {
        metaBits.push('<span>当前走 AWS 机房默认出口 IP · 点击右侧可为此容器独立分配静态住宅 IP</span>');
      }
      if (rt && cfg?.enabled) {
        const tun = `隧道：住宅 ${rt.activeProxyTunnels || 0} / 直连 ${rt.activeDirectTunnels || 0}`;
        const ctrs = rt.counters ? ` · 累计回退 ${rt.counters.failovers || 0} 次 / 恢复 ${rt.counters.recoveries || 0} 次` : '';
        metaBits.push(`<span>${esc(tun + ctrs)}</span>`);
      }
      if (totalSessCnt > 0) {
        metaBits.push(`<span>OpenWA 会话：在线 ${activeSessCnt}/${totalSessCnt} · 已绑中继 ${boundSessCnt}/${totalSessCnt}</span>`);
      }
      if (ow.configured && !ow.hasAdminKey) {
        const keyFile = item.primary ? `openwa-${sid}.admin.key` : `openwa-${sid}-${item.slot}.admin.key`;
        metaBits.push('<span class="tech-px-warn-txt">缺少 <code>' + esc(keyFile) + '</code></span>');
      }

      const alertBar = cfg?.enabled && !cfg.forceDirect && rt?.activeMode === 'fallback_direct'
        ? `<div class="tech-px-alert is-danger">${icon('TriangleAlert')}<div><strong>已自动退回机房 IP 保障 WhatsApp 不断线</strong>（起始：${esc(fmtDate(rt.fallbackSince))} · 连续失败 ${rt.consecutiveFailures || 0} 次）。最近错误：<code>${esc(rt.lastError || '连接超时')}</code>${cfg.autoRecover !== false ? `。后台每 ${g.probeIntervalSec || 30}s 持续探测，连续成功 ${g.recoverThreshold || 3} 次后自动切回。` : ''}</div></div>`
        : (cfg?.enabled && item.needsReconnect
          ? `<div class="tech-px-alert is-warn">${icon('TriangleAlert')}<div>当前有 <strong>${activeSessCnt}</strong> 个在线会话尚未切入代理中继 <code>${esc(item.relayUrl)}</code>。点击「重连在线会话生效」即可切入（仅重连在线会话，<strong>跳过待重连老号</strong>，保留登录态不掉 QR）。</div></div>`
          : (!cfg?.enabled && item.needsReconnect
            ? `<div class="tech-px-alert is-warn">${icon('TriangleAlert')}<div>代理已停用（中继已立即切回机房直连）；如需彻底解绑 OpenWA 中继参数，可点「重连在线会话」。</div></div>`
            : ''));

      const evs = Array.isArray(rt?.events) ? rt.events : [];
      const eventsHtml = evs.length
        ? `<details class="tech-px-events"><summary>切换与探活日志（最近 ${evs.length} 条 · 已脱敏）</summary><div class="tech-px-evlist">${evs.map(ev => {
            const [lbl, tone] = evLabel(ev.kind);
            return `<div class="tech-px-evrow"><span class="fid-master-badge is-${tone}">${esc(lbl)}</span><time>${esc(fmtDate(ev.at))}</time><span>${esc(ev.reason || '')}${ev.egressIp ? ` · IP ${esc(ev.egressIp)}` : ''}${ev.latencyMs ? ` · ${ev.latencyMs}ms` : ''}</span></div>`;
          }).join('')}</div></details>`
        : '';

      let editorHtml = '';
      if (isEdit && state.proxyDraft) {
        const dr = state.proxyDraft;
        const tr = state.proxyTestResult;
        const testBanner = tr
          ? (tr.ok
            ? `<div class="tech-px-test is-ok"><strong>连通正常</strong> · <code>${esc(g.probeHost || 'web.whatsapp.com')}:${g.probePort || 443}</code> TLS 握手 <strong>${tr.latencyMs}ms</strong>${tr.egressIp ? ` · 代理出口 IP：<code>${esc(tr.egressIp)}</code>${tr.datacenterIp ? (tr.ipChanged ? `（已区别于机房 IP <code>${esc(tr.datacenterIp)}</code>）` : `（⚠️ 与机房 IP <code>${esc(tr.datacenterIp)}</code> 相同！）`) : ''}` : ' · 未获取到回显 IP（但 WhatsApp 通道可达）'}</div>`
            : `<div class="tech-px-test is-fail"><strong>连通失败</strong> · ${esc(tr.error || '无法连接代理')}${tr.latencyMs ? `（${tr.latencyMs}ms）` : ''}</div>`)
          : '';
        editorHtml = `<form class="tech-px-form" id="tech-proxy-site-form" data-site="${esc(pKey)}">
          <div class="tech-px-quick">
            <label><span>一键粘贴代理串（自动解析）</span>
              <div class="tech-px-quick-row">
                <input type="text" name="quickUrl" class="fid-input" value="${esc(dr.quickUrl)}" placeholder="支持 socks5://user:pass@ip:port、http://user:pass@ip:port 或 ip:port:user:pass" autocomplete="off">
                <button type="button" class="fid-btn slim" data-tech="proxyParse">解析填充</button>
              </div>
            </label>
          </div>
          <div class="tech-px-grid">
            <label><span>协议 *</span>
              <select name="protocol" class="fid-input">
                <option value="socks5" ${dr.protocol === 'socks5' ? 'selected' : ''}>SOCKS5（推荐 · 远程 DNS 无泄漏 · 支持账密）</option>
                <option value="http" ${dr.protocol === 'http' ? 'selected' : ''}>HTTP（支持账密 / IP 白名单）</option>
                <option value="https" ${dr.protocol === 'https' ? 'selected' : ''}>HTTPS（TLS 加密代理）</option>
              </select>
            </label>
            <label><span>静态住宅 IP / 域名 *</span>
              <input type="text" name="host" class="fid-input" value="${esc(dr.host)}" placeholder="例如 203.0.113.88 或 res.proxy-vendor.com" required autocomplete="off">
            </label>
            <label><span>端口 *</span>
              <input type="number" name="port" class="fid-input" min="1" max="65535" value="${esc(dr.port)}" placeholder="1080 / 8080" required>
            </label>
            <label><span>用户名（白名单免密可留空）</span>
              <input type="text" name="username" class="fid-input" value="${esc(dr.username)}" placeholder="proxy_user" autocomplete="off">
            </label>
            <label><span>密码${dr.hasPassword ? '（已安全保存，留空不改）' : '（可选）'}</span>
              <div class="tech-px-pass-row">
                <input type="${state.proxyShowPass ? 'text' : 'password'}" name="password" class="fid-input" value="${esc(dr.password)}" placeholder="${dr.hasPassword ? '••••••••（留空保留原密码）' : '输入代理密码'}" autocomplete="new-password">
                <button type="button" class="fid-btn slim" data-tech="proxyTogglePass">${state.proxyShowPass ? '隐藏' : '显示'}</button>
              </div>
            </label>
            <label><span>备注（地区 / 供应商 / 到期日）</span>
              <input type="text" name="note" class="fid-input" maxlength="120" value="${esc(dr.note)}" placeholder="如 美国俄亥俄静态住宅 · 2027-01 到期">
            </label>
          </div>
          <div class="tech-px-checks">
            <label><input type="checkbox" name="enabled" ${dr.enabled ? 'checked' : ''}><span>启用静态住宅代理</span></label>
            <label><input type="checkbox" name="failoverToDirect" ${dr.failoverToDirect ? 'checked' : ''}><span><strong>失效自动退回机房 IP</strong>（推荐）</span></label>
            <label><input type="checkbox" name="autoRecover" ${dr.autoRecover ? 'checked' : ''}><span>代理恢复后自动切回住宅 IP</span></label>
            <label><input type="checkbox" name="dropDirectOnRecover" ${dr.dropDirectOnRecover ? 'checked' : ''}><span>恢复时断开旧直连隧道立即切回</span></label>
            <label><input type="checkbox" name="forceDirect" ${dr.forceDirect ? 'checked' : ''}><span>临时手动直连机房（保留配置）</span></label>
            ${dr.hasPassword ? `<label><input type="checkbox" name="clearPassword" ${dr.clearPassword ? 'checked' : ''}><span>清除已保存密码</span></label>` : ''}
          </div>
          ${testBanner}
          <div class="tech-px-form-foot">
            <div class="tech-px-btn-group">
              <button type="button" class="fid-btn" data-tech="proxyTest" ${state.proxyTesting || state.proxySaving ? 'disabled' : ''}>${icon('RefreshCw')}${state.proxyTesting ? '探测中…' : '测试连通性与出口 IP'}</button>
              ${cfg ? `<button type="button" class="fid-btn danger" data-tech="proxyRemove" data-id="${esc(pKey)}" ${state.proxySaving || busy ? 'disabled' : ''}>移除代理</button>` : ''}
            </div>
            <div class="tech-px-btn-group">
              <button type="button" class="fid-btn" data-tech="proxyCancel" ${state.proxySaving ? 'disabled' : ''}>取消</button>
              <button type="submit" class="fid-btn" ${state.proxySaving ? 'disabled' : ''}>${state.proxySaving ? '保存中…' : '仅保存配置'}</button>
              <button type="button" class="fid-btn blue" data-tech="proxySaveReconnect" ${state.proxySaving ? 'disabled' : ''}>${state.proxySaving ? '应用中…' : '保存并重连在线会话'}</button>
            </div>
          </div>
        </form>`;
      }

      const showDropBtn = Boolean(cfg?.enabled && !cfg.forceDirect && rt?.activeMode === 'proxy' && (rt?.activeDirectTunnels || 0) > 0);
      return `<article class="fid-master-card tech-px-card${cardTone}" data-tech-proxy-site="${esc(pKey)}">
        <div class="tech-px-head">
          <div class="tech-px-id">
            <strong><code>${esc(sid)}</code></strong>
            ${slotTagHtml}
            ${item.disabled ? '<span class="fid-master-badge is-muted">已封存</span>' : ''}
            ${item.slotState && item.slotState !== 'ready' ? `<span class="fid-master-badge is-muted">${esc(item.slotState)}</span>` : ''}
            ${statusBadge}
          </div>
          <div class="tech-px-actions">
            ${item.needsReconnect ? `<button type="button" class="fid-btn blue slim" data-tech="proxyReconnect" data-id="${esc(pKey)}" ${busy ? 'disabled' : ''}>${busy ? '重连中…' : '重连在线会话生效'}</button>` : ''}
            ${showDropBtn ? `<button type="button" class="fid-btn slim" data-tech="proxyDropDirect" data-id="${esc(pKey)}" ${busy ? 'disabled' : ''}>断开旧直连隧道 (${rt.activeDirectTunnels})</button>` : ''}
            ${cfg?.enabled ? `<button type="button" class="fid-btn slim" data-tech="proxyToggleForce" data-id="${esc(pKey)}" ${busy ? 'disabled' : ''}>${cfg.forceDirect ? '恢复走住宅' : '临时直连'}</button>` : ''}
            <button type="button" class="fid-btn slim${!cfg ? ' blue' : ''}" data-tech="proxyEdit" data-id="${esc(pKey)}">${isEdit ? '收起编辑' : (cfg ? '编辑代理' : '配置静态住宅 IP')}</button>
          </div>
        </div>
        <div class="tech-px-meta">${metaBits.join('')}</div>
        ${alertBar}
        ${editorHtml}
        ${eventsHtml}
      </article>`;
    }).join('');

    return `<section class="tech-px-kpis" data-tech-proxy-kpis>
      <div class="fid-master-card tech-px-kpi"><span>已启用代理容器槽位</span><strong>${enabledSites.length} <small>/ ${sites.length}</small></strong></div>
      <div class="fid-master-card tech-px-kpi is-on"><span>正常走静态住宅 IP</span><strong>${liveProxySites.length}</strong></div>
      <div class="fid-master-card tech-px-kpi${fallbackSites.length ? ' is-danger' : ''}"><span>自动退回机房 IP</span><strong>${fallbackSites.length}</strong>${fallbackSites.length ? '<small>请排查上游代理</small>' : '<small>0 故障</small>'}</div>
      <div class="fid-master-card tech-px-kpi">
        <div class="tech-px-kpi-top"><span>机房基准出口 IP</span><button type="button" class="fid-btn slim tech-px-linkbtn" data-tech="proxyRefreshDc">重测</button></div>
        <strong class="tech-px-ip">${esc(d.datacenterIp || '待检测')}</strong>
        ${pendingBindSites.length ? `<small class="tech-px-warn-txt">${pendingBindSites.length} 个槽位待重连生效</small>` : `<small>中继端口 :${d.relayPort || 18080}+（每容器独立）</small>`}
      </div>
    </section>

    <details class="fid-master-card tech-px-global">
      <summary>
        <span>${icon('ShieldCheck')}<strong>全局健康探测与自动回退策略</strong></span>
        <small>每 ${g.probeIntervalSec || 30}s 探测 <code>${esc(g.probeHost || 'web.whatsapp.com')}:${g.probePort || 443}</code> · 超时 ${g.probeTimeoutMs || 8000}ms · 连续失败 ${g.failThreshold || 2} 次退回机房 · 连续成功 ${g.recoverThreshold || 3} 次自动恢复</small>
      </summary>
      <form id="tech-proxy-global-form" class="tech-px-global-form">
        <div class="tech-px-grid">
          <label><span>探测周期（15–300 秒）</span><input type="number" name="probeIntervalSec" class="fid-input" min="15" max="300" value="${esc(g.probeIntervalSec || 30)}"></label>
          <label><span>单次超时（2000–20000 毫秒）</span><input type="number" name="probeTimeoutMs" class="fid-input" min="2000" max="20000" step="500" value="${esc(g.probeTimeoutMs || 8000)}"></label>
          <label><span>连续失败几次退回机房（1–10）</span><input type="number" name="failThreshold" class="fid-input" min="1" max="10" value="${esc(g.failThreshold || 2)}"></label>
          <label><span>连续成功几次恢复住宅（1–10）</span><input type="number" name="recoverThreshold" class="fid-input" min="1" max="10" value="${esc(g.recoverThreshold || 3)}"></label>
          <label><span>出口 IP 核验周期（60–3600 秒）</span><input type="number" name="ipCheckIntervalSec" class="fid-input" min="60" max="3600" step="60" value="${esc(g.ipCheckIntervalSec || 600)}"></label>
        </div>
        <div class="tech-px-form-foot">
          <span class="fid-master-quiet">单次实时连接失败时若已开启自动退回，会当场内联直连机房 IP 重试，不卡死 WhatsApp 收发。</span>
          <button type="submit" class="fid-btn blue slim" ${state.proxyGlobalSaving ? 'disabled' : ''}>${state.proxyGlobalSaving ? '保存中…' : '保存全局策略'}</button>
        </div>
      </form>
    </details>

    <div class="tech-px-list" data-tech-proxy-list>
      ${siteCards || '<p class="fid-master-note">暂无可配置的员工子站。</p>'}
    </div>

    <section class="fid-master-card tech-px-help">
      <h3>${icon('LockKeyhole')}工作原理与安全说明</h3>
      <ul>
        <li><strong>协议全支持</strong>：由各子站内置私网中继（<code>:${d.relayPort || 18080}</code>，不暴露公网）转发，完整支持 <code>SOCKS5</code>（含账密认证与远程 DNS 解析，解决 Chromium 原生限制）及 <code>HTTP / HTTPS</code>。</li>
        <li><strong>零重启故障转移</strong>：首次为某子站启用代理需点一次「重连在线会话生效」（保留登录态不掉 QR，<strong>自动跳过待重连老号防误唤醒</strong>）；之后换 IP、换密码、代理宕机退回机房 IP 及自动恢复均 <strong>热切换、不重启 OpenWA 容器或 Chromium</strong>。</li>
        <li><strong>凭据与内网隔离</strong>：代理密码仅保存在服务端 <code>openwa-proxies.json</code>（权限 <code>600</code>），不写入 OpenWA 数据库、不回传前端明文；内置 SSRF 防护拦截内网/回环/云元数据地址；OpenWA Webhook 回调始终直连内网。</li>
        <li><strong>新号自动继承</strong>：已启用代理的子站，员工后续新扫码绑定的 WhatsApp 账号从首包（含二维码阶段）即自动走该静态住宅 IP。</li>
      </ul>
    </section>`;
  }

  function jumpsTabHTML() {
    if (state.jumpsLoading && !state.jumpsData) return '<p class="fid-master-note">正在读取独立站跳转协议与脱敏日志…</p>';
    const d = state.jumpsData || { logs: [], stats: {} };
    const st = d.stats || {};
    const logs = Array.isArray(d.logs) ? d.logs : [];
    const draft = state.jumpDraft || (state.jumpDraft = defaultJumpDraft());
    const builtUrl = buildJumpUrl(draft);
    const protoTemplate = `${location.origin}/#new-customer?phone={phone}&name={name}`;
    const snippet = [
      `function buildScrmJumpUrl(c) {`,
      `  const p = new URLSearchParams();`,
      `  p.set('phone', c.phone);              // 必填，建议带区号如 +17876744579`,
      `  if (c.name)    p.set('name', c.name);`,
      `  if (c.country) p.set('country', c.country);`,
      `  if (c.state)   p.set('state', c.state); // PR 自动识别波多黎各 +1`,
      `  if (c.city)    p.set('city', c.city);`,
      `  if (c.address) p.set('address', c.address);`,
      `  if (c.email)   p.set('email', c.email);`,
      `  if (c.order)   p.set('order', c.order);`,
      `  if (c.amount)  p.set('amount', String(c.amount));`,
      `  if (c.event)   p.set('event', c.event); // abandoned_checkout | order_created | order_paid`,
      `  if (c.store)   p.set('store', c.store);`,
      `  if (c.source)  p.set('source', c.source);`,
      `  return '${location.origin}/#new-customer?' + p.toString();`,
      `}`,
      ``,
      `// 复用已打开的 SCRM 标签页（0 新增标签页、0 重刷、自动切焦点）：`,
      `// 重要：不要写 target="_blank" 或 rel="noreferrer" / "noopener"，否则会切断窗口复用！`,
      `let _waScrmWin = null;`,
      `function openInWaScrm(url, event) {`,
      `  if (event && (event.metaKey || event.ctrlKey || event.shiftKey || event.button === 1)) return;`,
      `  if (event) event.preventDefault();`,
      `  const origin = '${location.origin}';`,
      `  if (_waScrmWin && !_waScrmWin.closed) {`,
      `    try {`,
      `      _waScrmWin.postMessage({ type: 'wa-scrm:deeplink', url, nonce: String(Date.now()) }, origin);`,
      `      _waScrmWin.focus();`,
      `      return;`,
      `    } catch {}`,
      `  }`,
      `  _waScrmWin = window.open(url, 'wa_scrm_desk');`,
      `  try { _waScrmWin?.focus?.(); } catch {}`,
      `}`,
      `// React / HTML 用法：`,
      `// <a href={url} target="wa_scrm_desk" onClick={(e) => openInWaScrm(url, e)} title="一键跳转 WA Desk SCRM 建档跟进">📞</a>`,
    ].join('\n');

    const eventBadge = ev => {
      const map = {
        abandoned_checkout: ['弃单', 'warn'],
        order_created: ['下单', 'on'],
        order_paid: ['已付款', 'on'],
        general: ['快捷建档', 'muted'],
      };
      const [txt, tone] = map[ev] || [ev || '快捷建档', 'muted'];
      return `<span class="fid-master-badge is-${tone}">${esc(txt)}</span>`;
    };

    const outcomeBadge = oc => {
      const map = {
        created: ['已创建客户', 'on', '手机号已通过 WhatsApp 核验并创建客户档案'],
        existing: ['老客直达聊天', 'info', '子站已存在该手机号，直接定位并打开客户聊天会话'],
        unregistered: ['未注册WA拦阻', 'muted', '弹窗自动核验该手机号未注册 WhatsApp，已阻止创建'],
      };
      const [txt, tone, tip] = map[oc] || [oc || '未知', 'muted', ''];
      return `<span class="fid-master-badge is-${tone}" title="${esc(tip)}">${esc(txt)}</span>`;
    };

    const logRows = logs.map(l => `<tr>
      <td><code>#${l.seq}</code><br><small>${esc(fmtDate(l.createdAt))}</small></td>
      <td><strong><code>${esc(l.siteId)}</code></strong>${l.username ? `<br><small>${esc(l.username)}</small>` : ''}</td>
      <td>${eventBadge(l.event)}</td>
      <td><code>${esc(l.orderNumber || '—')}</code>${l.store ? `<br><small>${esc(l.store)}</small>` : ''}</td>
      <td>${l.amount ? `${esc(l.currency || 'USD')} ${esc(l.amount)}` : '—'}</td>
      <td><code>${esc(l.phoneMask || '—')}</code></td>
      <td>${outcomeBadge(l.outcome)}</td>
    </tr>`).join('');

    return `<section class="ms-kpi-grid tech-kpi-4">
      <div class="ms-kpi-card">
        <span class="ms-kpi-label">跳转协议地址（免 Token / 免绑号）</span>
        <strong class="ms-kpi-val tech-kpi-sm" style="font-size:12.5px;word-break:break-all"><code>${esc(protoTemplate)}</code></strong>
        <span class="ms-kpi-sub"><button type="button" class="link" data-tech="copyJumpBase">一键复制协议模板</button></span>
      </div>
      <div class="ms-kpi-card">
        <span class="ms-kpi-label">累计独立站跳转</span>
        <strong class="ms-kpi-val">${fmtNum(st.total)}</strong>
        <span class="ms-kpi-sub">已建档 ${fmtNum(st.created)} · 老客直达 ${fmtNum(st.existing)} · 未注册拦阻 ${fmtNum(st.unregistered)}</span>
      </div>
      <div class="ms-kpi-card">
        <span class="ms-kpi-label">近 24 小时跳转</span>
        <strong class="ms-kpi-val">${fmtNum(st.last24h)}</strong>
        <span class="ms-kpi-sub">点击即刻唤起弹窗 · 零延迟无轮询</span>
      </div>
      <div class="ms-kpi-card">
        <span class="ms-kpi-label">活跃使用子站</span>
        <strong class="ms-kpi-val">${fmtNum(st.sites)}</strong>
        <span class="ms-kpi-sub">按浏览器 Cookie 登录态自动归属子站</span>
      </div>
    </section>

    <div class="tech-grid-2">
      <section class="fid-master-card tech-provider-card">
        <div class="ms-card-toolbar">
          <div class="ms-card-title"><h2>${icon('Link')}跳转链接生成器 &amp; 一键试跳</h2><span>实时拼接协议 URL；若本机已登录员工工作台，点右下角可直接跳入并预填核验</span></div>
        </div>
        <form id="tech-jump-builder-form" class="tech-provider-form" novalidate>
          <div class="tech-params-row">
            <label class="field">客户手机号（必填，含区号）
              <input class="fid-input" type="text" name="phone" value="${esc(draft.phone)}" placeholder="+17876744579">
            </label>
            <label class="field">客户称呼
              <input class="fid-input" type="text" name="name" value="${esc(draft.name)}" placeholder="Michael Reyes Garcia">
            </label>
          </div>
          <div class="tech-params-row">
            <label class="field">国家代码（如 US / CA / GB）
              <input class="fid-input" type="text" name="country" value="${esc(draft.country)}" placeholder="US">
            </label>
            <label class="field">州 / 地区（PR 自动切波多黎各 +1）
              <input class="fid-input" type="text" name="state" value="${esc(draft.state)}" placeholder="PR / TX / CA">
            </label>
          </div>
          <div class="tech-params-row">
            <label class="field">城市
              <input class="fid-input" type="text" name="city" value="${esc(draft.city)}" placeholder="las piedras">
            </label>
            <label class="field">事件类型
              <select class="fid-select" name="event">
                <option value="order_created"${draft.event === 'order_created' ? ' selected' : ''}>独立站下单（order_created）</option>
                <option value="abandoned_checkout"${draft.event === 'abandoned_checkout' ? ' selected' : ''}>独立站弃单（abandoned_checkout）</option>
                <option value="order_paid"${draft.event === 'order_paid' ? ' selected' : ''}>已付款订单（order_paid）</option>
                <option value="general"${draft.event === 'general' ? ' selected' : ''}>普通联系（general）</option>
              </select>
            </label>
          </div>
          <div class="tech-params-row">
            <label class="field">订单号 / 弃单号
              <input class="fid-input" type="text" name="order" value="${esc(draft.order)}" placeholder="#10482">
            </label>
            <label class="field">订单金额（USD）
              <input class="fid-input" type="text" name="amount" value="${esc(draft.amount)}" placeholder="382.00">
            </label>
          </div>
          <div class="tech-params-row">
            <label class="field">独立站域名
              <input class="fid-input" type="text" name="store" value="${esc(draft.store)}" placeholder="vialcove.com">
            </label>
            <label class="field">来源渠道
              <input class="fid-input" type="text" name="source" value="${esc(draft.source)}" placeholder="Facebook 广告">
            </label>
          </div>
          <div class="tech-jump-url-box">
            <span>生成的跳转链接预览：</span>
            <code id="tech-jump-preview-url">${esc(builtUrl)}</code>
          </div>
          <div class="tech-params-foot">
            <button type="button" class="fid-btn slim" data-tech="copyBuiltJump">${icon('Copy')}复制此链接</button>
            <a id="tech-jump-test-link" class="fid-btn blue" href="${esc(builtUrl)}" target="wa_scrm_desk" data-tech="openBuiltJump">${icon('ExternalLink')}一键试跳到 SCRM</a>
          </div>
        </form>
      </section>

      <section class="fid-master-card tech-provider-card">
        <div class="ms-card-toolbar">
          <div class="ms-card-title"><h2>${icon('FileText')}独立站前端接入代码（零 Token 配置）</h2><span>在订单/客户手机号旁挂载电话图标链接即可，无需在独立站保存任何密钥或员工 WhatsApp 号</span></div>
          <button type="button" class="fid-btn slim" data-tech="copyJumpSnippet">${icon('Copy')}复制前端代码</button>
        </div>
        <pre class="tech-code-pre" id="tech-jump-snippet-code">${esc(snippet)}</pre>
        <div class="tech-hook-notes">
          <strong>归属与换号免疫：</strong>点击后自动沿用员工本机已登录的 SCRM Cookie 归属子站，弹窗默认选中在线 WhatsApp 接待号（多号可下拉切换）；即使 WhatsApp 封号换号，独立站零改动。
          <br><strong>复用已开标签页：</strong>链接固定 <code>target="wa_scrm_desk"</code>（切勿加 <code>rel="noreferrer"</code>），点击通过 <code>openInWaScrm</code> 发送 <code>postMessage</code> 原位 0 刷新直达；即便从旧链接新开临时页，SCRM 也会在启动前通过同源 <code>BroadcastChannel</code> 无感转交给已打开的 SCRM 标签页并自动关闭临时页，绝不触发「已在其他页面打开」。
          <br><strong>自动去重与 WA 核验：</strong>老客手机号直接打开现有聊天会话；新客自动触发 OpenWA 核验，未注册 WhatsApp 将红字拦截不可建档，已注册点「创建」一步入档并记入下方日志。
        </div>
      </section>
    </div>

    <section class="fid-master-card ms-table-card">
      <div class="ms-card-toolbar"><div class="ms-card-title"><h2>${icon('History')}最近 50 条独立站跳转日志（脱敏）</h2><span>每 30 秒自动刷新 · 仅记录员工子站、单号、脱敏手机号与处理结果，不保存任何客户明文手机号与聊天</span></div></div>
      <div class="fid-table-scroll"><table class="fid-table fid-master-table">
        <thead><tr><th>序号 / 时间</th><th>员工子站</th><th>事件类型</th><th>单号 / 店铺</th><th>金额</th><th>客户手机（脱敏）</th><th>处理结果</th></tr></thead>
        <tbody>${logRows || '<tr><td colspan="7" class="fid-master-quiet">暂无跳转日志：员工在独立站点击电话图标跳转到 SCRM 后，将在此实时记录脱敏审计日志。</td></tr>'}</tbody>
      </table></div>
    </section>`;
  }

  function ssoTabHTML() {
    if (state.ssoLoading && !state.ssoData) return '<p class="fid-master-note">正在读取 SSO / 通行密钥配置…</p>';
    const d = state.ssoData || { config: { configured: false, issuerUrl: '', clientId: '', hasClientSecret: false, clientSecretMask: '', enabledUsers: [], enabledCount: 0 }, idpReachable: false, accounts: [] };
    const cfg = d.config || {};
    const accounts = Array.isArray(d.accounts) ? d.accounts : [];
    const enabledCount = accounts.filter(a => a.ssoEnabled).length;
    const activeAccounts = accounts.filter(a => !a.disabled).length;
    const q = String(state.ssoSearch || '').trim().toLowerCase();
    const filtered = q ? accounts.filter(a => `${a.username} ${a.name} ${a.site || ''} ${a.role}`.toLowerCase().includes(q)) : accounts;
    const roleLabel = r => (r === 'admin' ? '管理员' : r === 'supervisor' ? '主管' : '客服');
    const cbUrl = `${location.origin}/api/auth/sso/callback`;
    const tr = state.ssoTestResult;
    const testBanner = tr
      ? (tr.ok
        ? `<div class="tech-sso-probe is-ok"><strong>连通性正常</strong>（${esc(tr.latencyMs)} ms）· Issuer: <code>${esc(tr.issuer)}</code> · RP ID: <code>${esc(tr.rpId || '未声明')}</code> · JWKS 公钥数: ${esc(tr.jwksKeys)}${tr.clientAuthOk === true ? ' · Client 密钥校验通过' : tr.clientAuthOk === false ? ' · <strong>Client 密钥校验未通过</strong>' : ''}</div>`
        : `<div class="tech-sso-probe is-err"><strong>连接失败</strong>：${esc(tr.error || '无法访问独立认证服务')}</div>`)
      : '';
    const rows = filtered.map(a => {
      const busy = state.ssoToggling === a.username;
      const pkBadge = a.passkeyCount === null
        ? '<span class="fid-master-badge is-muted">未探测</span>'
        : a.passkeyCount > 0
          ? `<span class="fid-master-badge is-on">${esc(a.passkeyCount)} 把</span>`
          : '<span class="fid-master-badge is-muted">0 把</span>';
      const checked = a.ssoEnabled ? 'checked' : '';
      const disabledAttr = (busy || a.disabled || !cfg.configured) ? 'disabled' : '';
      const tip = !cfg.configured ? '请先完成上方独立认证服务连接配置' : a.disabled ? '账号已停用' : (a.ssoEnabled ? '点击关闭该账号的 SSO 登录权限' : '点击为该账号开启 Alpha Passkey / SSO');
      return `<tr class="${a.disabled ? 'is-muted' : ''}">
        <td><strong>${esc(a.username)}</strong>${a.disabled ? ' <span class="fid-master-badge is-warn">已停用</span>' : ''}</td>
        <td>${esc(a.name)}</td>
        <td><span class="fid-master-badge ${a.role === 'agent' ? 'is-muted' : 'is-info'}">${roleLabel(a.role)}</span></td>
        <td>${a.site ? `<code>${esc(a.site)}</code>` : '—'}</td>
        <td>${pkBadge}</td>
        <td>
          <label class="tech-sso-switch" title="${esc(tip)}">
            <input type="checkbox" data-tech-sso-user="${esc(a.username)}" ${checked} ${disabledAttr}>
            <span class="wa-notify-track" aria-hidden="true"><span class="wa-notify-thumb"></span></span>
            <span>${busy ? '保存中…' : (a.ssoEnabled ? '已开启' : '已关闭')}</span>
          </label>
        </td>
      </tr>`;
    }).join('');
    return `<div class="tech-sso-stack">
      <section class="fid-master-card">
        <div class="ms-card-toolbar">
          <div class="ms-card-title">
            <h2>${icon('LockKeyhole')}独立认证服务（OIDC / Apple Passkey）<span class="fid-master-badge ${cfg.configured ? (d.idpReachable ? 'is-on' : 'is-warn') : 'is-muted'}">${cfg.configured ? (d.idpReachable ? '已连接' : '已配置') : '未配置'}</span></h2>
            <span>WA-SCRM 仅作为标准 OAuth 2.0 PKCE / OIDC 客户端接入外部独立认证服务；未来迁移到独立认证服务器只需修改 Issuer URL。</span>
          </div>
          <div class="ms-card-ops">
            <button type="button" class="fid-btn slim" data-tech="ssoTest" ${state.ssoTesting ? 'disabled' : ''}>${icon('RefreshCw')}${state.ssoTesting ? '探测中…' : '测试连通性'}</button>
          </div>
        </div>
        ${testBanner}
        <form id="tech-sso-form" class="tech-sso-form" novalidate>
          <div class="tech-sso-grid">
            <label class="tech-field">
              <span>OIDC Issuer URL</span>
              <input class="fid-input" name="issuerUrl" type="url" value="${esc(cfg.issuerUrl || '')}" placeholder="https://scrm.lunhuiyan.com/sso" autocomplete="off">
              <small>未来迁移至独立服务器时改为如 <code>https://auth.lunhuiyan.com</code>（保持 <code>rpId = lunhuiyan.com</code> 免重绑 Passkey）</small>
            </label>
            <label class="tech-field">
              <span>Client ID</span>
              <input class="fid-input" name="clientId" type="text" value="${esc(cfg.clientId || '')}" placeholder="wa-scrm" autocomplete="off">
              <small>回调地址（Redirect URI）：<code>${esc(cbUrl)}</code></small>
            </label>
            <label class="tech-field">
              <span>Client Secret ${cfg.hasClientSecret ? `<em class="tech-secret-mask">当前：${esc(cfg.clientSecretMask)}</em>` : ''}</span>
              <input class="fid-input" name="clientSecret" type="password" value="" placeholder="${cfg.hasClientSecret ? '留空表示保持当前密钥不变' : '填写认证服务分配的 Client Secret'}" autocomplete="new-password">
              <small>仅服务端保存（<code>0600</code>），永不向浏览器回传明文</small>
            </label>
          </div>
          <div class="tech-sso-form-foot">
            <button type="submit" class="fid-btn blue slim" ${state.ssoSaving ? 'disabled' : ''}>${state.ssoSaving ? '保存中…' : '保存连接配置'}</button>
            ${cfg.updatedAt ? `<span class="fid-small-note">最近更新：${esc(new Date(cfg.updatedAt).toLocaleString('zh-CN', { hour12: false }))}（${esc(cfg.updatedBy || 'system')}）</span>` : '<span class="fid-small-note">所有账号默认关闭，配置连接后按需逐个开启</span>'}
          </div>
        </form>
      </section>

      <section class="fid-master-card">
        <div class="ms-card-toolbar">
          <div class="ms-card-title">
            <h2>${icon('ShieldCheck')}账号级 Passkey / SSO 开关（Alpha · 默认全关）<span class="fid-master-badge ${enabledCount > 0 ? 'is-on' : 'is-muted'}">已开启 ${enabledCount} / ${activeAccounts}</span></h2>
            <span>关闭时走<strong>原生密码登录</strong>；开启后该账号将<strong>禁止密码直登并强制跳转独立认证中心</strong>（首次 0 把密钥需验证一次原密码后自动跳转绑定，开启瞬间自动注销旧会话）。<code>/tech</code> 运维入口始终保留原生密码作为应急开关。</span>
          </div>
          <div class="ms-card-ops">
            <input type="search" class="fid-input tech-sso-search" id="tech-sso-search" value="${esc(state.ssoSearch || '')}" placeholder="筛选账号 / 姓名 / 子站…">
            ${enabledCount > 0 ? '<button type="button" class="fid-btn slim" data-tech="ssoDisableAll">全部关闭</button>' : ''}
          </div>
        </div>
        <div class="fid-table-scroll"><table class="fid-table fid-master-table">
          <thead><tr><th>登录名</th><th>姓名</th><th>角色</th><th>绑定子站</th><th>已绑 Passkey</th><th>SSO / Passkey 开关</th></tr></thead>
          <tbody>${rows || '<tr><td colspan="6" class="fid-master-quiet">暂无匹配的业务账号。</td></tr>'}</tbody>
        </table></div>
      </section>
    </div>`;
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
          <li class="is-allow"><strong>允许</strong>：全站脱敏 AI 调用计数、宿主机容器配额、OpenWA 上游补丁监控、独立站跳转建档协议与脱敏日志</li>
          <li class="is-deny"><strong>后端硬隔离（403）</strong>：所有员工子站业务文档 <code>/api/data</code>、主管客户列表与撞单雷达</li>
          <li class="is-deny"><strong>后端硬隔离（403）</strong>：所有聊天记录明细、客户手机号、聊天图片/语音媒体、团队素材库与业务报价单</li>
          <li class="is-deny"><strong>后端硬隔离（403）</strong>：账号创建、停用封存、过户交接与销毁（仅管理员 / 主管按权限执行）</li>
        </ul>
      </section>
    </div>`;
  }

  function sidebarHTML() {
    const openwaWarn = state.openwaMonitor?.ok && ['update-needs-repatch', 'update-low-risk'].includes(state.openwaMonitor.status);
    const opsProxyList = state.proxiesData?.sites || state.data?.ops?.sites || [];
    const pxFallbackCnt = opsProxyList.filter(s => {
      const cfg = s.config || s.proxy;
      const mode = s.runtime?.activeMode || s.proxy?.activeMode;
      return cfg?.enabled && !cfg.forceDirect && mode === 'fallback_direct';
    }).length;
    const pxEnabledCnt = opsProxyList.filter(s => (s.config || s.proxy)?.enabled).length;
    const pxBadge = pxFallbackCnt > 0 ? `回退 ${pxFallbackCnt}` : (pxEnabledCnt > 0 ? `开 ${pxEnabledCnt}` : '');
    const pxBadgeTone = pxFallbackCnt > 0 ? 'is-danger' : (pxEnabledCnt > 0 ? 'is-on' : '');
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
        ${navBtn('proxies', '出口代理 IP', 'Link', pxBadge, pxBadgeTone)}
        ${navBtn('email', '邮件通道', 'Mail', state.emailData?.channels?.filter(c => c.enabled).length ? `开 ${state.emailData.channels.filter(c => c.enabled).length}` : '', state.emailData?.channels?.filter(c => c.enabled).length ? 'is-on' : '')}
        ${navBtn('jumps', '独立站跳转协议', 'Link')}
        ${navBtn('sso', 'SSO / 通行密钥', 'LockKeyhole', state.ssoData?.config?.enabledCount ? `开 ${state.ssoData.config.enabledCount}` : 'Alpha', state.ssoData?.config?.enabledCount ? 'is-on' : '')}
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
      proxies: ['静态住宅出口代理 IP', '为每个员工子站独立配置静态住宅代理（SOCKS5 / HTTP / HTTPS），内置实时探活与失效自动退回机房 IP，零重启保护 WhatsApp 不断线。'],
      email: ['多域名邮件通道（Cloudflare）', '为 7 个独立站分别配置所属 Cloudflare 账号的 Email Sending 发信凭据、英文名前缀策略、DNS 实时检测与 Email Worker 收信密钥（严格零业务正文访问）。'],
      jumps: ['独立站跳转协议与日志', '免 Token、免绑 WhatsApp 号：独立站电话图标直接按浏览器 Cookie 登录态跳转预填建档，并在此查看脱敏审计日志。'],
      sso: ['SSO / Passkey', '连接独立认证服务并按单个客服号粒度强制切换 Passkey 单点登录（默认全关走原生密码；开启即拦截密码直登并重定向至认证中心；/tech 始终保留运维密码）。'],
      system: ['系统安全基线与权限隔离', '查看运行时参数、HTTPS 安全策略及 Tech 运维角色的数据隔离边界。'],
    };
    const [title, desc] = meta[state.tab] || meta.ai;
    const body = state.tab === 'usage' ? usageTabHTML() : state.tab === 'ops' ? opsTabHTML() : state.tab === 'proxies' ? proxiesTabHTML() : state.tab === 'email' ? emailTabHTML() : state.tab === 'jumps' ? jumpsTabHTML() : state.tab === 'sso' ? ssoTabHTML() : state.tab === 'system' ? systemTabHTML() : aiTabHTML();

    root.innerHTML = `<div class="ms-shell${state.navCollapsed ? ' is-collapsed' : ''}">
      ${sidebarHTML()}
      ${state.navMobileOpen ? '<div class="ms-nav-backdrop" data-tech="closeMobileNav"></div>' : ''}
      <div class="ms-main">
        <header class="fid-master-top">
          <button type="button" class="icon-button ms-mobile-menu" data-tech="toggleMobileNav" aria-label="展开导航">${icon('Menu')}</button>
          <span class="fid-master-title tech-role-pill">Tech 运维视角</span>
          ${state.apiPrefix === '/tech' ? '<span class="fid-master-badge is-on tech-channel-badge" title="独立会话 Cookie（Path=/tech），与主站业务账号互不干扰">独立通道 /tech</span>' : ''}
          <span class="ms-top-crumb" style="min-width:0;flex:0 1 auto">${esc(title)}</span>
          <span class="tech-openwa-pill">${openwaTopbarPillHTML()}</span>
          <div class="ms-top-right">
            <div class="wa-tz-switcher" data-wa-tz-host="tech"></div>
            <div class="wa-notify-host" data-wa-notify-host="tech"></div>
            <span class="fid-master-user">${esc(state.user.name)}（${esc(state.user.username)}）</span>
            <button type="button" class="fid-btn slim ms-leave-btn" data-tech="leave" aria-label="退出登录">${icon('LogOut')}<span class="ms-leave-label">退出登录</span></button>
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
        window.WA_ROUTER?.push(window.WA_ROUTER.build('tech.tab', { tab: state.tab }), { silent: true });
        render();
        if (state.tab === 'ops' && !state.openwaMonitor) loadOpenwaMonitor(false);
        if (state.tab === 'proxies') loadProxies({ silent: Boolean(state.proxiesData) });
        if (state.tab === 'email') loadEmailChannels({ silent: Boolean(state.emailData) });
        if (state.tab === 'jumps') loadStoreJumps({ silent: Boolean(state.jumpsData) });
        if (state.tab === 'sso') loadSsoConfig({ silent: Boolean(state.ssoData) });
        return;
      }
      if (act === 'toggleNav') { state.navCollapsed = !state.navCollapsed; render(); return; }
      if (act === 'toggleMobileNav') { state.navMobileOpen = !state.navMobileOpen; render(); return; }
      if (act === 'closeMobileNav') { state.navMobileOpen = false; render(); return; }
      if (act === 'reload') { await loadOverview(); if (state.tab === 'ops') loadOpenwaMonitor(false); if (state.tab === 'proxies') loadProxies(); if (state.tab === 'email') loadEmailChannels(); if (state.tab === 'jumps') loadStoreJumps(); if (state.tab === 'sso') loadSsoConfig(); return; }
      if (act === 'opsQuotaEdit') {
        const cur = Number(btn.dataset.cur || 2);
        const raw = prompt(`设置子站 ${id} 的独立 OpenWA 容器槽位上限（1–8；留空恢复全站默认）：`, String(cur));
        if (raw === null) return;
        const trimmed = raw.trim();
        const maxSlots = trimmed === '' ? null : Number(trimmed);
        if (maxSlots !== null && (!Number.isInteger(maxSlots) || maxSlots < 1 || maxSlots > 8)) {
          say('槽位上限需为 1–8 的整数。');
          return;
        }
        const res = await req('/api/auth/wa-slots/quota', { method: 'PUT', body: { siteId: id, maxSlots } });
        if (res.status === 200 && res.body?.ok) {
          say(maxSlots === null ? `子站 ${id} 已恢复继承全站默认配额（${res.body.quota?.defaultMaxSlots || 2}）。` : `子站 ${id} 容器槽位上限已更新为 ${maxSlots}。`);
          await loadOverview({ silent: true });
        } else {
          say(res.body?.message || '更新容器配额失败。');
        }
        return;
      }
      if (act === 'proxyGoto') {
        state.tab = 'proxies';
        state.navMobileOpen = false;
        window.WA_ROUTER?.push(window.WA_ROUTER.build('tech.tab', { tab: 'proxies' }), { silent: true });
        if (!state.proxiesData) {
          await loadProxies();
        }
        const target = findProxyEntry(id);
        if (target) {
          state.proxyEditingSite = target.proxyKey;
          state.proxyDraft = makeProxyDraft(target);
          state.proxyTestResult = null;
          state.proxyShowPass = false;
        }
        render();
        return;
      }
      if (act === 'proxyRefreshDc') { loadProxies({ refreshIp: true }); return; }
      if (act === 'emailCheckDns') { loadEmailChannels({ silent: true, checkDns: true }); return; }
      if (act === 'emailToggleWorker') {
        state.emailWorkerOpen = !state.emailWorkerOpen;
        if (state.emailWorkerOpen && !state.emailWorkerScript) {
          loadEmailChannels({ silent: true, worker: true });
        } else render();
        return;
      }
      if (act === 'emailCopyWorker') {
        if (state.emailWorkerScript) {
          try { await navigator.clipboard.writeText(state.emailWorkerScript); say('已复制 worker.js 脚本。'); } catch { say('请手动全选文本框复制。'); }
        }
        return;
      }
      if (act === 'emailCopyInboundUrl') {
        const u = state.emailData?.inbound?.url || 'https://scrm.lunhuiyan.com/api/email/inbound';
        try { await navigator.clipboard.writeText(u); say('已复制入站 Webhook URL。'); } catch { say(u); }
        return;
      }
      if (act === 'emailRotateSecret') { await rotateEmailInboundSecret(); return; }
      if (act === 'emailCopySecret') {
        if (state.emailRevealedSecret) {
          try { await navigator.clipboard.writeText(state.emailRevealedSecret); say('已复制入站密钥。'); } catch { say('请手动选中复制。'); }
        }
        return;
      }
      if (act === 'emailHideSecret') { state.emailRevealedSecret = ''; render(); return; }
      if (act === 'emailEdit') {
        if (state.emailEditingStore === id) {
          state.emailEditingStore = '';
          state.emailDraft = null;
          state.emailTestResult = null;
        } else {
          const row = (state.emailData?.channels || []).find(x => x.storeId === id);
          if (row) {
            state.emailEditingStore = id;
            state.emailDraft = makeEmailDraft(row);
            state.emailTestResult = null;
            state.emailShowToken = false;
          }
        }
        render();
        setTimeout(() => document.querySelector('.tech-em-editor')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 30);
        return;
      }
      if (act === 'emailCloseEdit') { state.emailEditingStore = ''; state.emailDraft = null; state.emailTestResult = null; render(); return; }
      if (act === 'emailToggleToken') { syncEmailDraftFromForm(); state.emailShowToken = !state.emailShowToken; render(); return; }
      if (act === 'emailTest') { await testEmailChannel(); return; }
      if (act === 'emailRemove') { await removeEmailChannel(id); return; }
      if (act === 'proxyEdit') {
        if (state.proxyEditingSite === id) {
          state.proxyEditingSite = '';
          state.proxyDraft = null;
          state.proxyTestResult = null;
          state.proxyShowPass = false;
        } else {
          const item = findProxyEntry(id);
          state.proxyEditingSite = item ? item.proxyKey : (id || '');
          state.proxyDraft = makeProxyDraft(item);
          state.proxyTestResult = null;
          state.proxyShowPass = false;
        }
        render();
        return;
      }
      if (act === 'proxyCancel') {
        state.proxyEditingSite = '';
        state.proxyDraft = null;
        state.proxyTestResult = null;
        state.proxyShowPass = false;
        render();
        return;
      }
      if (act === 'proxyTogglePass') {
        syncProxyDraftFromForm();
        state.proxyShowPass = !state.proxyShowPass;
        render();
        return;
      }
      if (act === 'proxyParse') {
        const d = syncProxyDraftFromForm();
        const parsed = clientParseProxyLine(d?.quickUrl || '', d?.protocol || 'socks5');
        if (!parsed) {
          say('无法解析该代理串，请检查格式（如 socks5://user:pass@ip:port 或 ip:port:user:pass）。');
          return;
        }
        Object.assign(d, parsed);
        d.quickUrl = '';
        d.clearPassword = false;
        state.proxyTestResult = null;
        say(`已解析 ${parsed.protocol.toUpperCase()}://${parsed.host}:${parsed.port}，原粘贴框已清空。`);
        render();
        return;
      }
      if (act === 'proxyTest') { await testProxyDraft(); return; }
      if (act === 'proxySaveReconnect') {
        if (!confirm(`确定保存并重连子站 ${state.proxyEditingSite} 当前在线的 WhatsApp 会话？\n（仅重连在线会话，跳过待重连老号；保留登录态，无需重新扫码）`)) return;
        await saveProxySite({ reconnectActive: true });
        return;
      }
      if (act === 'proxyReconnect') {
        if (!confirm(`确定同步代理并重连子站 ${id} 的在线 WhatsApp 会话？\n（仅重连在线会话，自动跳过待重连老号；保留登录态不掉 QR）`)) return;
        await runProxyAction(id, 'reconnect_sessions');
        return;
      }
      if (act === 'proxyDropDirect') {
        await runProxyAction(id, 'drop_direct_tunnels');
        return;
      }
      if (act === 'proxyToggleForce') {
        const item = findProxyEntry(id);
        if (item) await toggleProxyForceDirect(item);
        return;
      }
      if (act === 'proxyRemove') {
        if (!confirm(`确定移除子站 ${id} 的静态住宅代理配置并切回机房直连？`)) return;
        await runProxyAction(id, 'clear_proxy', { remove: true, reconnectActive: false });
        return;
      }
      if (act === 'ssoTest') { testSsoConnection(); return; }
      if (act === 'ssoDisableAll') {
        if (!confirm('确定关闭所有账号的 SSO / Passkey 登录开关？已登录会话与原生密码登录不受影响。')) return;
        const r = await req('/api/site/tech/sso', { method: 'PUT', body: { enabledUsers: [] } });
        if (r.status === 200 && r.body) { state.ssoData = r.body; say('已关闭全部账号的 SSO / Passkey 开关。'); render(); }
        return;
      }
      if (act === 'close') { closeDialog(); return; }
      if (act === 'leave') {
        await req('/api/auth/logout', { method: 'POST', body: {} });
        window.WA_ROUTER?.replace(state.apiPrefix === '/tech' ? '/tech' : '/login', { silent: true });
        location.reload();
        return;
      }
      if (act === 'backMaster' && typeof state.onBack === 'function') {
        stop();
        state.onBack({ fromRoute: false });
        return;
      }
      if (act === 'openwaCheck') { loadOpenwaMonitor(true); return; }
      if (act === 'openwaGotoOps') {
        closeOpenwaPop();
        state.tab = 'ops';
        window.WA_ROUTER?.push('/tech/ops', { silent: true });
        render();
        if (!state.openwaMonitor) loadOpenwaMonitor(false);
        return;
      }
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
      if (act === 'toggleFallbackKey') { state.showFallbackKey = !state.showFallbackKey; render(); return; }
      if (act === 'toggleVoiceKey') { state.showVoiceKey = !state.showVoiceKey; render(); return; }
      if (act === 'testProvider') { await testProviderConfig(); return; }
      if (act === 'resetProvider') { await saveProviderConfig({ reset: true }); return; }
      if (act === 'copyJumpBase') {
        const u = `${location.origin}/#new-customer?phone={phone}&name={name}`;
        say(copyText(u) ? '已复制独立站跳转协议模板。' : '复制失败，请手动复制。');
        return;
      }
      if (act === 'copyBuiltJump') {
        const u = buildJumpUrl(state.jumpDraft);
        say(copyText(u) ? '已复制生成的跳转链接。' : '复制失败，请手动复制。');
        return;
      }
      if (act === 'openBuiltJump') {
        event.preventDefault();
        const u = buildJumpUrl(state.jumpDraft);
        if (state.scrmTestWin && !state.scrmTestWin.closed) {
          try {
            state.scrmTestWin.postMessage({ type: 'wa-scrm:deeplink', url: u, nonce: String(Date.now()) }, location.origin);
            state.scrmTestWin.focus();
            say('已复用原 SCRM 标签页并发送跳转指令。');
            return;
          } catch {}
        }
        state.scrmTestWin = window.open(u, 'wa_scrm_desk');
        try { state.scrmTestWin?.focus?.(); } catch {}
        return;
      }
      if (act === 'copyJumpSnippet') {
        const txt = $('#tech-jump-snippet-code')?.textContent || '';
        say(copyText(txt) ? '已复制独立站前端接入代码。' : '复制失败，请手动复制。');
        return;
      }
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
      const ssoUser = event.target?.dataset?.techSsoUser;
      if (ssoUser) {
        await toggleSsoAccount(ssoUser, Boolean(event.target.checked));
        return;
      }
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
        if (name === 'fallbackProvider') {
          const prevPreset = FALLBACK_PROVIDERS_UI.find(p => p.id === d.fallback.provider);
          d.fallback.provider = event.target.value;
          if (prevPreset?.baseUrl && d.fallback.baseUrl === prevPreset.baseUrl) d.fallback.baseUrl = '';
          state.providerDraft = d;
          state.providerDirty = true;
          render();
          return;
        }
        if (name === 'fallbackSameKey') {
          d.fallback.sameKey = Boolean(event.target.checked);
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
          if (form.elements.fallbackReasoning) d.fallback.reasoning = form.elements.fallbackReasoning.value;
          if (form.elements.fallbackLimitField) d.fallback.limitField = form.elements.fallbackLimitField.value;
          state.providerDraft = d;
          state.providerDirty = true;
        }
        return;
      }
      if (event.target.closest?.('#tech-jump-builder-form')) {
        const d = state.jumpDraft || (state.jumpDraft = defaultJumpDraft());
        const n = event.target.name;
        if (n && Object.hasOwn(d, n)) {
          d[n] = event.target.value;
          const u = buildJumpUrl(d);
          const pre = $('#tech-jump-preview-url');
          const lnk = $('#tech-jump-test-link');
          if (pre) pre.textContent = u;
          if (lnk) lnk.setAttribute('href', u);
        }
        return;
      }
      if (event.target.closest?.('#tech-ai-params')) {
        state.dirty = true;
      }
    });

    document.addEventListener('input', event => {
      if (!state.active) return;
      if (event.target.closest?.('#tech-jump-builder-form')) {
        const d = state.jumpDraft || (state.jumpDraft = defaultJumpDraft());
        const n = event.target.name;
        if (n && Object.hasOwn(d, n)) {
          d[n] = event.target.value;
          const u = buildJumpUrl(d);
          const pre = $('#tech-jump-preview-url');
          const lnk = $('#tech-jump-test-link');
          if (pre) pre.textContent = u;
          if (lnk) lnk.setAttribute('href', u);
        }
        return;
      }
      if (event.target.closest?.('#tech-provider-form')) {
        const d = state.providerDraft || cloneProviderConfig(state.data?.providerConfig);
        const n = event.target.name, v = event.target.value;
        if (n === 'textModel') d.text.model = v;
        else if (n === 'textBaseUrl') d.text.baseUrl = v;
        else if (n === 'textApiKey') d.text.apiKey = v;
        else if (n === 'textMaxTokens') d.text.maxOutputTokens = v;
        else if (n === 'textTimeoutMs') d.text.timeoutMs = v;
        else if (n === 'fallbackModel') d.fallback.model = v;
        else if (n === 'fallbackBaseUrl') d.fallback.baseUrl = v;
        else if (n === 'fallbackApiKey') d.fallback.apiKey = v;
        else if (n === 'fallbackMaxTokens') d.fallback.maxOutputTokens = v;
        else if (n === 'fallbackTimeoutMs') d.fallback.timeoutMs = v;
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
      if (event.target?.id === 'tech-sso-form') {
        event.preventDefault();
        await saveSsoConnection(event.target);
        return;
      }
      if (event.target?.id === 'tech-proxy-global-form') {
        event.preventDefault();
        await saveProxyGlobal(event.target);
        return;
      }
      if (event.target?.id === 'tech-proxy-site-form') {
        event.preventDefault();
        await saveProxySite({ reconnectActive: false });
        return;
      }
      if (event.target?.id === 'tech-email-global-form') {
        event.preventDefault();
        await saveEmailGlobal(event.target);
        return;
      }
      if (event.target?.id === 'tech-email-store-form') {
        event.preventDefault();
        await saveEmailChannel();
        return;
      }
      if (event.target?.id === 'tech-jump-builder-form') {
        event.preventDefault();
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
    window.WA_ROUTER?.subscribe(route => {
      if (!state.active || !route) return;
      if (route.scope === 'master' && typeof state.onBack === 'function') {
        stop();
        state.onBack({ fromRoute: true });
        return;
      }
      if (route.scope !== 'tech') return;
      if ($('#dialog')?.open) closeDialog();
      state.tab = route.params.tab || 'ai';
      state.navMobileOpen = false;
      render();
      if (state.tab === 'ops' && !state.openwaMonitor) loadOpenwaMonitor(false);
      if (state.tab === 'proxies') loadProxies({ silent: Boolean(state.proxiesData) });
      if (state.tab === 'email') loadEmailChannels({ silent: Boolean(state.emailData) });
      if (state.tab === 'jumps') loadStoreJumps({ silent: Boolean(state.jumpsData) });
      if (state.tab === 'sso') loadSsoConfig({ silent: Boolean(state.ssoData) });
    });
    document.addEventListener('input', event => {
      if (!state.active) return;
      if (event.target?.id === 'tech-sso-search') {
        state.ssoSearch = event.target.value;
        const pos = event.target.selectionStart;
        render();
        const nextEl = $('#tech-sso-search');
        if (nextEl) { nextEl.focus({ preventScroll: true }); try { nextEl.setSelectionRange(pos, pos); } catch {} }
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
    const initRoute = window.WA_ROUTER?.current();
    state.tab = initRoute?.scope === 'tech' && initRoute.params?.tab ? initRoute.params.tab : 'ai';
    window.WA_ROUTER?.replace(window.WA_ROUTER.build('tech.tab', { tab: state.tab }), { silent: true });
    state.dirty = false;
    state.draft = null;
    state.providerDirty = false;
    state.providerDraft = null;
    state.providerTestResult = null;
    state.showTextKey = false;
    state.showFallbackKey = false;
    state.showVoiceKey = false;
    state.jumpsData = null;
    state.jumpDraft = null;
    state.ssoData = null;
    state.ssoTestResult = null;
    state.ssoToggling = '';
    state.ssoSearch = '';
    state.proxiesData = null;
    state.proxyEditingSite = '';
    state.proxyDraft = null;
    state.proxyTestResult = null;
    state.proxyShowPass = false;
    state.proxyApplying = '';
    state.emailData = null;
    state.emailEditingStore = '';
    state.emailDraft = null;
    state.emailTestResult = null;
    state.emailShowToken = false;
    state.emailRevealedSecret = '';
    state.emailWorkerOpen = false;
    const root = $('#master');
    $('#app-shell').hidden = true;
    $('#subsite-login').hidden = true;
    root.setAttribute('aria-label', 'Tech 运维中心');
    root.hidden = false;
    loadOverview();
    loadOpenwaMonitor(false);
    if (state.tab === 'proxies') loadProxies();
    if (state.tab === 'email') loadEmailChannels();
    if (state.tab === 'jumps') loadStoreJumps();
    if (state.tab === 'sso') loadSsoConfig();
    state.timer = setInterval(() => {
      if (state.active && !document.hidden && !$('#dialog')?.open && !state.dirty && !state.providerDirty && !state.proxyEditingSite && !state.emailEditingStore) {
        loadOverview({ silent: true });
        if (state.tab === 'proxies') loadProxies({ silent: true });
        if (state.tab === 'email') loadEmailChannels({ silent: true });
        if (state.tab === 'jumps') loadStoreJumps({ silent: true });
      }
    }, 30000);
  };
})();
