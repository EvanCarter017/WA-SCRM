  // AI capabilities: the single integration point for every AI feature (translation today).
  // To add a capability: 1) list it in AI_CAPABILITIES; 2) call aiRun(id, input, meta) where the result is
  // needed and apply the result in .then(); 3) teach the provider to answer it.
  // Every provider call leaves one usage record in data.ai.usage and adds to the totals of its capability.
  const AI_CAPABILITIES = [
    { id: 'translate.inbound', name: '会话消息翻译', description: '把会话里的消息译为所选的译文语言，显示在原文下方。每条消息只翻译一次，译文保存后不再重复翻译；打开会话时补译还没有译文的消息。' },
    { id: 'translate.outbound', name: '发送前翻译', description: '把你输入的回复和快捷回复译为客户的语言，发送前可预览。' },
    { id: 'voice.transcribe', name: '语音转文字', description: '打开会话时自动将最新语音转成文字并译为所选的译文语言；历史语音也可点击「转文字」手动转写。' },
    { id: 'reply.rewrite', name: '改写回复', description: '点击消息框上方的「改写」，按你的要求与所选人设在聊天区生成 3 条候选草稿气泡（附译文），可点选、原地手动或 AI 微调后一键发送。' },
  ];
  // The provider answers run(capabilityId, input) with a Promise of { text } (a rewrite also with its preview): the
  // page's own server relays the request to the model service (ai-relay.cjs), so the service key never reaches the
  // browser. Without a server that has a model service configured there is no provider, and no capability runs.
  const AI_PROVIDERS = {
    server: { name: '服务器中转', run: (capabilityId, input) => capabilityId === 'voice.transcribe' ? aiRelayTranscribe(input) : capabilityId === 'reply.rewrite' ? aiRelayRewrite(input) : capabilityId === 'translate.outbound' ? aiRelayReply(input) : aiRelayTranslate(input) },
  };
  // Languages offered for a customer: the language replies are put into. Any other language can be typed in.
  const AI_CUSTOMER_LANGUAGES = ['英语', '西班牙语', '葡萄牙语', '法语', '德语', '意大利语', '荷兰语', '波兰语', '俄语', '土耳其语', '阿拉伯语', '印地语', '印尼语', '马来语', '越南语', '泰语', '菲律宾语', '日语', '韩语', '中文'];
  // A language name as the relay accepts it: letters of any script, spaces and a few separators.
  const AI_LANGUAGE_NAME = /^[\p{L}\p{M} ()·-]{1,40}$/u;
  // Default customer language is English at read time (owner decision 2026-11-28); unset chats keep language ''
  // so merges never confuse a fallback with a human choice. Agents can switch any chat or pick 'none' (original).
  const AI_DEFAULT_LANGUAGE = '英语';
  const AI_NO_LANGUAGE = 'none';
  const AI_LEGACY_OTHER = '其他';
  function aiExplicitLanguage(c) {
    const raw = String(c?.language || '').trim();
    return raw && raw !== AI_LEGACY_OTHER ? raw : '';
  }
  function aiCustomerLanguage(c) {
    if (!c || c.language === AI_NO_LANGUAGE) return '';
    return c.language && c.language !== '其他' ? c.language : AI_DEFAULT_LANGUAGE;
  }
  function aiLanguageLabel(c) {
    return aiCustomerLanguage(c) || '原文发送';
  }
  // Languages offered for the translation shown below incoming messages.
  const AI_READ_LANGUAGES = ['中文', 'English', 'Español', 'Português', 'Français', 'Deutsch', 'Русский', 'العربية', '日本語', '한국어', 'Tiếng Việt', 'Bahasa Indonesia'];
  // How a reply should sound when it is translated: [value sent to the relay, label].
  const AI_TONES = [['casual', '轻松随意'], ['friendly', '亲切专业']];
  const AI_BUSINESS_MAX = 600;
  // Personas for 改写 (plan 092): at most this many, a name and a text of at most this length each, and the template a
  // new one starts from (the headings of the wa-translation plugin's template). An instruction for a rewrite is at
  // most AI_INSTRUCTION_MAX long. The relay allows the same lengths (ai-relay.cjs).
  const AI_PERSONAS_MAX = 20;
  const AI_PERSONA_NAME_MAX = 30;
  const AI_PERSONA_MAX = 4000;
  const AI_INSTRUCTION_MAX = 300;
  const AI_PERSONA_TEMPLATE = ['我是谁：', '我提供什么：', '产品详情与政策（具体报价请用「报价」选择）：', '优势与案例：', '沟通目标（例如：弄清需求、给出报价、约电话）：', '语气：', '需要避免的说法或承诺：', '参考回复（可选）：'].join('\n');
  // Which provider this page uses: none until the page's own server reports that a model service is configured,
  // then the server relay. A page opened as a file has none.
  const aiRuntime = { provider: null, status: null };
  // Drafts waiting for their translation, or for a rewrite (plan 092; its token then says rewrite): customer id → a
  // token of the newest request.
  const aiDraftPending = new Map();
  const AI_USAGE_KEPT = 200;
  const AI_USAGE_SHOWN = 20;
  const aiHalted = () => Boolean(window.WA_SITE?.halted?.());
  function aiStopQueues() {
    for (const [, waiting] of aiWaiting.splice(0)) aiAsked.delete(waiting.id);
    aiVoiceQueue.length = 0;
    if (aiVoiceTimer) { clearTimeout(aiVoiceTimer); aiVoiceTimer = 0; }
  }

  // The translation settings dialog held the only switch for showing translations below incoming messages
  // and was removed on 2026-11-20. A translation a message carries is now always shown; whether new
  // messages get one is decided by the switch of the capability translate.inbound on the AI page.
  ui.receiveTranslation = true;

  function aiSharedConfig() {
    const cfg = window.WA_SITE?.shared?.aiConfig;
    return cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : null;
  }
  function aiCapEnabled(id) {
    const shared = aiSharedConfig();
    if (shared?.enabled && typeof shared.enabled[id] === 'boolean') return shared.enabled[id];
    return data.ai?.enabled?.[id] !== false;
  }

  function aiSettings() {
    const settings = (data.ai ??= { enabled: {}, totals: {}, usage: [] });
    const shared = aiSharedConfig();
    for (const { id } of AI_CAPABILITIES) {
      if (shared?.enabled && typeof shared.enabled[id] === 'boolean') settings.enabled[id] = shared.enabled[id];
      else settings.enabled[id] ??= true;
      settings.totals[id] ??= { calls: 0, inputChars: 0, outputChars: 0 };
    }
    if (shared) {
      if (AI_READ_LANGUAGES.includes(shared.readLanguage)) settings.readLanguage = shared.readLanguage;
      if (AI_TONES.some(tone => tone[0] === shared.tone)) settings.tone = shared.tone;
      if (typeof shared.business === 'string') settings.business = shared.business;
    }
    if (!AI_READ_LANGUAGES.includes(settings.readLanguage)) settings.readLanguage = AI_READ_LANGUAGES[0];
    if (!AI_TONES.some(tone => tone[0] === settings.tone)) settings.tone = AI_TONES[0][0];
    if (typeof settings.business !== 'string') settings.business = '';
    if (typeof settings.sendGuard !== 'boolean') settings.sendGuard = shared ? shared.sendGuard !== false : true;
    // Personas (plan 092): [{ id, name, text }]; while there are any, the default is one of them.
    if (!Array.isArray(settings.personas)) settings.personas = [];
    if (!settings.personas.some(persona => persona.id === settings.defaultPersona)) settings.defaultPersona = settings.personas[0]?.id || '';
    return settings;
  }

  // One neutral record per provider call, plus running totals per capability.
  function aiRecordUsage(capabilityId, providerId, input, result, meta) {
    const settings = aiSettings();
    const inputChars = String(input.text || input.instruction || '').length;
    const outputChars = Array.isArray(result.options) ? result.options.reduce((sum, item) => sum + String(item?.text || '').length, 0) : result.text.length;
    settings.usage.unshift({
      id: nextId('ai'), at: new Date().toISOString(), capability: capabilityId, provider: providerId,
      by: ui.persona, customerId: meta.customerId || '', inputChars, outputChars, ok: result.ok,
    });
    settings.usage.length = Math.min(settings.usage.length, AI_USAGE_KEPT);
    const total = settings.totals[capabilityId];
    total.calls += 1;
    total.inputChars += inputChars;
    total.outputChars += outputChars;
    persist();
  }

  // The single entry point for every AI call. Resolves to { ok, text } (a rewrite also with preview / options); it never rejects.
  // A capability that is switched off, and every capability while no model service is connected, is not run
  // and leaves no usage record.
  function aiRun(capabilityId, input, meta = {}) {
    if (aiHalted()) { aiStopQueues(); return Promise.resolve({ ok: false, text: '', skipped: true }); }
    const settings = aiSettings();
    if (!settings.enabled[capabilityId] || !aiRuntime.provider) return Promise.resolve({ ok: false, text: '', skipped: true });
    const providerId = aiRuntime.provider;
    return Promise.resolve()
      .then(() => AI_PROVIDERS[providerId].run(capabilityId, input))
      .then(output => ({ text: String(output?.text || ''), kept: output?.cached === true, preview: String(output?.preview || ''), options: Array.isArray(output?.options) ? output.options : null }), () => ({ text: '', kept: false, preview: '', options: null }))
      .then(({ text, kept, preview, options }) => {
        if (aiHalted()) { aiStopQueues(); return { ok: false, text: '', skipped: true }; }
        const result = { ok: Boolean(text), text };
        if (options) result.options = options;
        // A translation the server had kept was not made again: it is no call to the model service.
        if (!kept) aiRecordUsage(capabilityId, providerId, input, result, meta);
        if (preview) result.preview = preview;
        return result;
      });
  }

  // The server relay: one translation per call. The relay detects the language of the text itself.
  // Rejects when the relay answers with an error, which aiRun turns into a call without result.
  function aiRelayTranslate(input) {
    return fetch('/api/ai/translate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: input.text, to: input.to }),
    }).then(response => response.json().then(body => response.ok ? { text: body.text, cached: body.cached === true } : Promise.reject(new Error('relay ' + body.error))));
  }

  // The server relay for a reply: the text is put into the customer's language with the chosen tone, with the
  // business description and the recent chat as context. A text already in that language comes back unchanged.
  function aiRelayReply(input) {
    return fetch('/api/ai/reply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: input.text, to: input.to, tone: input.tone, business: input.business, context: input.context }),
    }).then(response => response.json().then(body => response.ok ? { text: body.text } : Promise.reject(new Error('relay ' + body.error))));
  }

  // The server relay for a rewrite (plan 092): count=3 returns 3 candidate options for ghost bubbles;
  // count=1 (default) performs a minimal single-message edit for the inline editor's "AI 改" action.
  function aiRelayRewrite(input) {
    return fetch('/api/ai/rewrite', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: input.text,
        to: input.to,
        instruction: input.instruction,
        persona: input.persona,
        previewLanguage: input.previewLanguage,
        ...(input.count ? { count: input.count } : {}),
        ...(Array.isArray(input.context) ? { context: input.context } : {}),
        ...(typeof input.notes === 'string' && input.notes ? { notes: input.notes } : {}),
      }),
    }).then(response => response.json().then(body => response.ok
      ? { text: body.text, preview: body.preview, ...(Array.isArray(body.options) ? { options: body.options } : {}) }
      : Promise.reject(new Error('relay ' + body.error))));
  }

  // The server turns the voice note of a message into text: it holds the file and calls the speech service.
  function aiRelayTranscribe(input) {
    return fetch('/api/wa/transcribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: input.account, chat: input.chat, id: input.id }),
    }).then(response => response.json().then(body => response.ok ? { text: body.text } : Promise.reject(new Error('transcribe ' + body.error))));
  }

  // Ask the page's own server whether a model service is configured, and use the relay if it is.
  function aiDetectRelay() {
    if (!/^https?:$/.test(location.protocol)) return;
    fetch('/api/ai/status').then(response => response.ok ? response.json() : null).then(status => {
      aiRuntime.status = status;
      aiRuntime.provider = status?.configured ? 'server' : null;
      if (ui.view === 'ai' || ui.view === 'inbox') render();
    }).catch(() => {});
  }

  // ---- translation of the messages of a conversation ----
  // A message is translated at most once for a reading language. Its translation is kept on the message with
  // the language it was made for (translatedTo) and saved with the conversation; a message that is already in
  // the reading language is marked the same way and carries no translation. What is marked is never asked for
  // again: opening a conversation asks only for its messages that are not marked yet, the newest first, and a
  // message that arrives is asked for once. (A translation made before this marking existed carries no
  // language; it is left as it is.) The server keeps every translation too, so equal texts cost one request.
  const AI_TRANSLATE_AT_ONCE = 2;        // requests on their way at the same time
  const AI_TRANSLATE_GIVE_UP = 3;        // failures in a row after which the waiting messages are let go …
  const AI_TRANSLATE_PAUSE_MS = 60000;   // … and nothing more is asked for this long
  const aiWaiting = [];                  // [customer, message] pairs waiting for their turn
  const aiAsked = new Set();             // ids of the messages that wait or are on their way
  const aiTranslateFailed = new Set();   // ids of messages whose automatic translation failed (offers retry)
  let aiOnTheWay = 0, aiFailuresInARow = 0, aiPausedUntil = 0;

  function aiTranslationPendingHTML(c, m) {
    if (!m || m.revoked || m.translated || !ui.receiveTranslation) return '';
    if (aiAsked.has(m.id)) {
      return `<div class="message-translation is-pending" role="status"><span class="translation-label">${icon('LoaderCircle')}正在翻译…</span><span class="ai-trans-dots" aria-hidden="true"><i></i><i></i><i></i></span></div>`;
    }
    if (aiTranslateFailed.has(m.id)) {
      return `<div class="message-translation is-failed"><button type="button" class="fid-link ai-trans-retry" data-ai-retranslate="${esc(m.id)}">${icon('RotateCw')}译文获取失败 · 点击重试</button></div>`;
    }
    return '';
  }

  // Whether a message has words to translate: not the note that stands for a picture or a file, not a
  // withdrawn message, not a text without letters. A transcribed incoming voice note translates its transcript.
  const aiVoiceText = m => ((m.type === 'voice' || m.type === 'audio') && m.transcript ? String(m.transcript).trim() : '');
  function aiTranslatable(message) {
    const voice = aiVoiceText(message);
    if (voice) return !message.revoked && message.side === 'in' && !aiGuardNeutral(voice);
    const text = String(message.text || '').trim();
    return Boolean(text) && !message.revoked && text !== openwaMediaText[message.type] && text !== '[消息]' && !aiGuardNeutral(text);
  }
  const aiWantsTranslation = (message, language) => aiTranslatable(message) && !aiAsked.has(message.id)
    && (message.translatedTo ? message.translatedTo !== language : !message.translated);

  // Puts messages of a customer in the line. `first` puts them in front of what waits already: the conversation
  // on screen comes before messages that arrive elsewhere.
  function aiTranslateSoon(c, messages, first = false) {
    if (aiHalted()) return aiStopQueues();
    aiSettings();
    if (!aiCapEnabled('translate.inbound') || !aiRuntime.provider || Date.now() < aiPausedUntil) return;
    const pairs = messages.filter(message => aiWantsTranslation(message, settings.readLanguage)).map(message => [c, message]);
    for (const [, message] of pairs) { aiTranslateFailed.delete(message.id); aiAsked.add(message.id); }
    if (first) aiWaiting.unshift(...pairs);
    else aiWaiting.push(...pairs);
    if (pairs.length && ui.view === 'inbox' && $('#messages')?.dataset.customer === c.id) {
      queueMicrotask(() => aiRedraw(c));
    }
    aiTranslateNext();
  }
  function aiTranslateNext() {
    if (aiHalted()) return aiStopQueues();
    while (aiOnTheWay < AI_TRANSLATE_AT_ONCE && aiWaiting.length) {
      if (aiHalted()) return aiStopQueues();
      const [c, message] = aiWaiting.shift(), voice = aiVoiceText(message), text = voice || message.text, language = aiSettings().readLanguage;
      aiOnTheWay += 1;
      aiRun('translate.inbound', { text, to: language }, { customerId: c.id }).then(result => {
        aiOnTheWay -= 1;
        aiAsked.delete(message.id);
        if (aiHalted()) return aiStopQueues();
        if (result.ok && !message.revoked && (voice ? aiVoiceText(message) === text : message.text === text)) {
          aiFailuresInARow = 0;
          aiTranslateFailed.delete(message.id);
          message.translatedTo = language;
          if (result.text.trim() === text.trim()) delete message.translated;
          else message.translated = result.text;
          if (message.translated && c.preview === text) c.translation = message.translated;
          persist();
          aiRedraw(c);
        } else {
          if (!result.ok && !result.skipped) {
            aiTranslateFailed.add(message.id);
            if (++aiFailuresInARow >= AI_TRANSLATE_GIVE_UP) {
              // The service does not answer: what waits is let go, and asked for again when its conversation is
              // drawn after the pause.
              for (const [, waiting] of aiWaiting.splice(0)) aiAsked.delete(waiting.id);
              aiFailuresInARow = 0;
              aiPausedUntil = Date.now() + AI_TRANSLATE_PAUSE_MS;
            }
          }
          aiRedraw(c);
        }
        aiTranslateNext();
      });
    }
  }
  function aiRetryTranslate(messageId) {
    const c = selectedCustomer(), message = c && (data.messages[c.id] || []).find(m => m.id === messageId);
    if (!c || !message) return;
    aiPausedUntil = 0;
    aiFailuresInARow = 0;
    aiTranslateFailed.delete(message.id);
    delete message.translatedTo;
    aiTranslateSoon(c, [message], true);
  }
  // One message that has just arrived or was changed.
  function aiTranslateInbound(c, message) {
    aiTranslateSoon(c, [message]);
  }
  // The conversation on screen: its messages that carry no translation yet, the newest first.
  function aiTranslateConversation(c) {
    aiTranslateSoon(c, (data.messages[c.id] || []).slice().reverse(), true);
  }

  // Redraw the translation preview above the composer and the language hint beside it.
  function aiRefreshDraftPreview(c) {
    const preview = $('#translation-preview');
    if (ui.view !== 'inbox' || !preview || $('#messages')?.dataset.customer !== c.id) return;
    preview.innerHTML = previewHTML(c);
    paintIcons(preview);
    aiSyncDraftHint(c);
    const sendBtn = document.querySelector('[data-action="send"]');
    if (sendBtn) sendBtn.classList.toggle('is-translating', aiDraftPending.has(c.id));
  }
  function aiDraftBadge(c) {
    const state = aiDraftHint(c);
    return state === '发送原文' ? '' : state;
  }
  function aiSyncDraftHint(c) {
    const hint = $('.language-hint');
    if (!hint) return;
    const badge = aiDraftBadge(c);
    hint.textContent = badge;
    hint.dataset.state = badge;
    hint.hidden = !badge;
  }

  // What the relay gets for a reply: the text, the customer's language, the tone, the business description
  // and the last messages of the conversation as context.
  function aiOutboundInput(c, text) {
    const settings = aiSettings();
    const context = (data.messages[c.id] || []).slice(-6)
      .map(message => ({ from: message.side === 'out' ? 'me' : 'customer', text: String(message.text || '').slice(0, 300) }))
      .filter(message => message.text.trim());
    return { text, to: aiCustomerLanguage(c), tone: settings.tone, business: settings.business, context };
  }

  // Send guard. While the relay is in use, a reply that is not in the customer's language is translated first
  // and sent only after a second Enter. A customer without a chosen language is not guarded.
  // These helpers run while the page is drawn, so they read the saved settings without creating them.
  const aiGuardOn = () => {
    if (data.ai?.sendGuardLocal === true) return data.ai.sendGuard !== false;
    const shared = aiSharedConfig();
    if (shared && typeof shared.sendGuard === 'boolean') return shared.sendGuard;
    return data.ai?.sendGuard !== false;
  };
  function aiGuardActive(c) {
    return aiRuntime.provider === 'server' && aiGuardOn() && aiCapEnabled('translate.outbound') && Boolean(aiCustomerLanguage(c));
  }
  // Text that needs no translation in any language: no letters at all (numbers, emoji, links), or ok / no.
  function aiGuardNeutral(text) {
    const bare = text.replace(/https?:\/\/\S+|\S+@\S+/g, ' ');
    return !/\p{L}/u.test(bare) || /^(ok|okay|no)[.!?]*$/i.test(bare.trim());
  }
  // The same words, whatever the spacing, punctuation and capitals.
  const aiSameText = (a, b) => a.replace(/[\s\p{P}]/gu, '').toLowerCase() === b.replace(/[\s\p{P}]/gu, '').toLowerCase();

  // The words beside the message box: what Enter will do with the draft.
  function aiDraftHint(c) {
    if (aiDraftPending.has(c.id)) return aiDraftPending.get(c.id).rewrite ? '改写中…' : '翻译中…';
    const d = draft(c), text = d.text.trim();
    if (d.translated) return d.rewritten === d.translated ? '发送改写' : '发送译文';
    return aiGuardActive(c) && text && !aiGuardNeutral(text) ? '待翻译' : '发送原文';
  }
  // The line under the message box that explains the Enter key, and the translation shortcut where it works. A
  // shortcut that is Enter or Shift + Enter takes that key's place: then the send button sends, or no key makes a
  // new line.
  function aiEnterHint(c) {
    const enter = aiGuardActive(c) ? 'Enter 先翻译，再按一次发送' : 'Enter 发送';
    const keys = aiGuardActive(c) ? `${enter}；Shift + Enter 换行` : `${enter}，Shift + Enter 换行`;
    if (!aiShortcutReady(c)) return keys;
    const shortcut = aiShortcut(), named = `${esc(aiShortcutLabel(shortcut))} 翻译`;
    if (shortcut === 'Enter') return `${named}，点击「发送」发出；Shift + Enter 换行`;
    if (shortcut === 'Shift+Enter') return `${enter}；${named}`;
    return `${keys}；${named}`;
  }
  function aiKeysShort(c) {
    if (aiShortcutReady(c) && aiShortcut() === 'Enter') return 'Enter 翻译';
    return aiGuardActive(c) ? 'Enter 先翻译' : 'Enter 发送';
  }
  // The switch of the send guard, beside the message box. Shown only while the relay is in use.
  function aiGuardHTML(c) {
    if (aiRuntime.provider !== 'server' || !aiCustomerLanguage(c)) return '';
    const on = aiGuardOn();
    return `<button class="ai-guard${on ? ' on' : ''}" type="button" data-ai-guard aria-pressed="${on}" title="${on ? '发送保护已开启：不是客户语言的回复先翻译，确认后再发送' : '发送保护已关闭：回复按原文直接发送'}">${icon('ShieldCheck')}发送保护${on ? '开' : '关'}</button>`;
  }
  function aiSetGuard(on) {
    const settings = aiSettings();
    settings.sendGuard = on;
    settings.sendGuardLocal = true;
    persist();
    if (ui.view === 'ai') render();
    const c = selectedCustomer(), button = $('[data-ai-guard]');
    if (c && button) {
      button.outerHTML = aiGuardHTML(c);
      paintIcons($('.composer-tools'));
      aiRefreshDraftPreview(c);
      const enter = $('.composer-keys');
      if (enter) { enter.textContent = aiKeysShort(c); enter.title = aiEnterHint(c); }
    }
    toast(on ? '发送保护已开启。' : '发送保护已关闭，回复按原文直接发送。');
  }

  // Quick replies: the earlier layers fill the draft together with a prepared translation from the stored
  // quick-reply data. Take it off the draft and ask the integration point for a real translation instead, so
  // that translating before sending can be switched off and is recorded like every other AI call.
  const aiOldFillQuick = fillQuick;
  fillQuick = function(id) {
    const q = aiVisibleQuick().find(item => item.id === id), c = selectedCustomer();
    if (!q || !c) return;
    if (data.quickReplies.some(item => item.id === id)) {
      aiOldFillQuick(id);
    } else {
      ui.drafts[c.id] = { text: q.zh, translated: '', source: q.zh };
      persist();
      if ($('#dialog').open) close();
      fid.waTab = 'chat';
      fid.chatOpen = true;
      ui.mobileChat = true;
      if (ui.view !== 'inbox') navigate('inbox');
      else if (!$('.chat-pane') || !$('#composer-text')) render();
      else { const box = $('.chat-pane'); box.outerHTML = chatHTML(c); paintIcons(); scrollMessages(); }
      $('#composer-text')?.focus();
    }
    aiResizeComposer();
    const filled = c && ui.drafts[c.id];
    if (!q || !filled || filled.source !== q.zh) return;
    filled.translated = '';
    persist();
    // Without a model service, or for a customer without a chosen language, the original is sent.
    const targetLang = aiCustomerLanguage(c);
    if (!aiRuntime.provider || !targetLang) return aiRefreshDraftPreview(c);
    const request = {};
    aiDraftPending.set(c.id, request);
    aiRefreshDraftPreview(c);
    aiRun('translate.outbound', aiOutboundInput(c, q.zh), { customerId: c.id }).then(result => {
      if (aiDraftPending.get(c.id) === request) aiDraftPending.delete(c.id);
      const current = ui.drafts[c.id];
      if (result.ok && current && current.source === q.zh && current.text === q.zh && aiCustomerLanguage(c) === targetLang) {
        current.translated = result.text;
        delete current.rewritten;
        delete current.meaning;
        persist();
      } else if (!result.ok && !result.skipped) {
        toast('未能取得译文，草稿保持原文。');
      }
      aiRefreshDraftPreview(c);
    });
  };

  // A reply typed into the message box. With the send guard active, Enter does not send a text that is not
  // in the customer's language: it asks for the translation, shows it above the box, and the next Enter sends
  // it. A text the relay returns unchanged already is in the customer's language and is sent as typed.
  function aiTranslateDraft(c, text) {
    const targetLang = aiCustomerLanguage(c);
    const request = {};
    aiDraftPending.set(c.id, request);
    aiRefreshDraftPreview(c);
    aiRun('translate.outbound', aiOutboundInput(c, text), { customerId: c.id }).then(result => {
      if (aiDraftPending.get(c.id) === request) aiDraftPending.delete(c.id);
      const current = ui.drafts[c.id];
      const unchanged = current && current.text.trim() === text && aiCustomerLanguage(c) === targetLang;
      if (!result.ok) {
        if (!result.skipped) toast('未能取得译文，消息未发送。可再按 Enter 重试，或关闭发送保护后按原文发送。');
      } else if (unchanged && aiSameText(result.text, text)) {
        const box = $('#composer-text');
        if (ui.view === 'inbox' && selectedCustomer() === c && box && box.value.trim() === text) return aiOldSend();
      } else if (unchanged) {
        current.translated = result.text;
        current.source = text;
        delete current.rewritten;
        delete current.meaning;
        persist();
        toast(`已译为${targetLang}，确认后再按 Enter 发送。`);
      }
      aiRefreshDraftPreview(c);
    });
  }
  const aiOldSend = send;
  send = function() {
    const c = selectedCustomer(), box = $('#composer-text');
    const text = box ? box.value.trim() : '';
    if (!c || !text || account(c.account)?.state !== 'online') return aiOldSend();
    if (aiDraftPending.has(c.id)) return toast(aiDraftPending.get(c.id).rewrite ? '正在改写，请稍候。' : '正在翻译，请稍候。');
    if (!aiGuardActive(c)) return aiOldSend();
    const d = draft(c);
    if ((d.translated && d.source === text) || aiGuardNeutral(text)) return aiOldSend();
    aiTranslateDraft(c, text);
  };

  // ---- the translation shortcut (plans 060 and 062) ----
  // A key, or a combination of keys, set under the gear beside the customer's language. Pressed in the message
  // box it translates what was typed into the customer's language and shows the translation above the box,
  // whether or not the send guard is on; Enter (or the send button) then sends the translation, and what was typed
  // stays in the box. Any key can be the shortcut, with or without modifier keys, and so can modifier keys pressed
  // on their own (plan 062: the owner asked for any key). It is kept in the AI settings as e.g. "Ctrl+Enter", "F2",
  // "Backquote", "Alt+Shift+T" or "Ctrl": the modifier keys in the order Ctrl, Alt, Shift, Meta (on a Mac ⌘ counts
  // as Ctrl), then the key by its place on the keyboard (event.code; letters and digits as they are).
  const AI_SHORTCUT_DEFAULT = 'Ctrl+Enter';
  const AI_SHORTCUT_FORM = /^((Ctrl|Alt|Shift|Meta)\+){0,4}[A-Za-z0-9]{1,24}$/;
  const aiOnMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
  const AI_MODIFIERS = { Control: 'Ctrl', Alt: 'Alt', AltGraph: 'Alt', Shift: 'Shift', Meta: aiOnMac ? 'Ctrl' : 'Meta', OS: 'Meta' };
  const AI_MODIFIER_ORDER = ['Ctrl', 'Alt', 'Shift', 'Meta'];
  const AI_KEY_SIGNS = { Backquote: '`', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\', IntlBackslash: '\\', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Space: '空格', Escape: 'Esc', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', NumpadAdd: '小键盘 +', NumpadSubtract: '小键盘 -', NumpadMultiply: '小键盘 *', NumpadDivide: '小键盘 /', NumpadDecimal: '小键盘 .', Meta: 'Win' };
  // How a shortcut is shown: "Ctrl + Enter", "F2", "`", "小键盘 5".
  const aiShortcutLabel = combo => combo.split('+').map(part => AI_KEY_SIGNS[part] || part.replace(/^Numpad(\d)$/, '小键盘 $1')).join(' + ');
  // Why a stored value cannot be the shortcut (it names no key), or '' when it can.
  const aiShortcutProblem = combo => (AI_SHORTCUT_FORM.test(combo || '') ? '' : '没有读到按键：请点击上面的框，再按一次想用的键。');
  // The shortcut in use: the one set under the gear, read without creating the settings, or the default.
  const aiShortcut = () => (aiShortcutProblem(data.ai?.translateKey) ? AI_SHORTCUT_DEFAULT : data.ai.translateKey);
  // The combination a key press makes, e.g. "Ctrl+Shift+K" or "F2"; '' for a modifier key, which counts only when
  // it is pressed on its own (below). The key is told by its place on the keyboard (event.code), so that Alt on a
  // Mac, which changes the character, still gives the letter.
  function aiShortcutOf(event) {
    if (AI_MODIFIERS[event.key]) return '';
    const code = event.code || '';
    const key = /^Key[A-Z]$/.test(code) ? code.slice(3) : /^Digit\d$/.test(code) ? code.slice(5) : code === 'NumpadEnter' ? 'Enter' : /^[A-Za-z0-9]{1,24}$/.test(code) ? code : String(event.key || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 24);
    if (!key) return '';
    const held = [event.ctrlKey || (aiOnMac && event.metaKey) ? 'Ctrl' : '', event.altKey ? 'Alt' : '', event.shiftKey ? 'Shift' : '', !aiOnMac && event.metaKey ? 'Meta' : ''];
    return [...held.filter(Boolean), key].join('+');
  }
  // Modifier keys pressed on their own (e.g. Ctrl pressed and let go): the ones held since every key was up, and
  // whether another key came in between, which makes them part of an ordinary combination instead.
  const aiLone = { held: new Set(), spoiled: false };
  const aiLoneReset = () => { aiLone.held.clear(); aiLone.spoiled = false; };
  function aiLoneDown(event) {
    if (AI_MODIFIERS[event.key]) aiLone.held.add(AI_MODIFIERS[event.key]);
    else aiLone.spoiled = true;
  }
  // At a key's release: once every modifier key is up, the ones pressed on their own ("Ctrl", "Ctrl+Shift"), or ''.
  function aiLoneUp(event) {
    if (event.ctrlKey || event.altKey || event.shiftKey || event.metaKey) return '';
    const combo = aiLone.spoiled ? '' : AI_MODIFIER_ORDER.filter(name => aiLone.held.has(name)).join('+');
    aiLoneReset();
    return combo;
  }
  // Whether Enter itself is the shortcut: then the send button sends the translation.
  const aiEnterTaken = () => aiShortcut() === 'Enter';
  // Whether the shortcut can translate for this customer: the relay is in use, translating replies is switched
  // on, and the customer has a language.
  const aiShortcutReady = c => aiRuntime.provider === 'server' && aiCapEnabled('translate.outbound') && Boolean(aiCustomerLanguage(c));
  // The gear beside the customer's language. Shown only while the relay is in use, like the send guard's switch.
  function aiShortcutGear() {
    if (aiRuntime.provider !== 'server') return '';
    return `<button type="button" class="icon-button ai-shortcut-gear" data-ai-shortcut aria-label="翻译快捷键设置" title="翻译快捷键：${esc(aiShortcutLabel(aiShortcut()))}">${icon('Settings')}</button>`;
  }
  // The panel under the gear. Its field records the next key press once it is clicked (or Enter or Space is pressed
  // on it): any key, with or without modifier keys, or modifier keys on their own. Until then Tab and Escape keep
  // their use there, so that the panel can be left with the keyboard.
  let aiRecording = false;
  function aiShortcutOpen() {
    const combo = aiShortcut();
    aiRecording = false;
    fidForm('翻译快捷键', 'ai-shortcut', `<p class="fid-field-help ai-shortcut-about">在消息框中按下快捷键，输入的内容会译为客户语言，显示在消息框上方；再按 Enter 或点击「发送」发送译文。</p>
      ${fidFormRow('快捷键', `<input class="fid-input ai-shortcut-key" id="ai-shortcut-key" value="${esc(aiShortcutLabel(combo))}" readonly aria-describedby="ai-shortcut-help"><input type="hidden" name="combo" value="${esc(combo)}"><span class="fid-field-help" id="ai-shortcut-help">点击上面的框，再按下想用的键：任意一个键或组合键都可以，例如 F2、\`、Tab 或 Ctrl + Enter，也可以单独按 Ctrl、Alt 等键。设为单独的字母、数字、空格、Enter 或 Shift 等键后，在消息框里按它就会翻译，不再输入、发送或换行。浏览器自己的快捷键（如 Ctrl + W）网页收不到。Mac 上 ⌘ 等同于 Ctrl。</span>${fidButton(`恢复默认（${aiShortcutLabel(AI_SHORTCUT_DEFAULT)}）`, '', '', 'slim', 'data-ai-shortcut-default')}`, 'ai-shortcut-key')}`, '保 存');
  }
  // Starts or stops recording in the panel's field; stopped, the field shows the shortcut kept in the form.
  function aiShortcutRecord(on) {
    const field = $('#ai-shortcut-key'), kept = $('#dialog [name="combo"]');
    aiRecording = Boolean(on && field && kept);
    aiLoneReset();
    if (field && kept) field.value = aiRecording ? '请按下新的快捷键…' : aiShortcutLabel(kept.value);
  }
  // Puts a combination into the panel's field and stops recording; a message shown before goes away.
  function aiShortcutShow(combo) {
    const field = $('#ai-shortcut-key'), kept = $('#dialog [name="combo"]');
    if (!field || !kept) return;
    kept.value = combo;
    aiShortcutRecord(false);
    $('#form-error').textContent = '';
    $('#dialog .field-error')?.remove();
    field.removeAttribute('aria-invalid');
    field.setAttribute('aria-describedby', 'ai-shortcut-help');
  }
  fidForms['ai-shortcut-form'] = (f, v) => {
    const combo = v('combo'), problem = aiShortcutProblem(combo);
    if (problem) return error(problem);
    aiSettings().translateKey = combo;
    persist();
    close();
    render();
    toast(`翻译快捷键已设为 ${aiShortcutLabel(combo)}。`);
  };
  // Translates what is typed, when the shortcut is pressed. Nothing is sent.
  function aiTranslateByShortcut() {
    const c = selectedCustomer(), box = $('#composer-text'), text = box ? box.value.trim() : '';
    if (!c || !text) return;
    if (aiRuntime.provider !== 'server') return toast('没有可用的翻译服务，无法翻译。');
    if (!aiCapEnabled('translate.outbound')) return toast('「发送前翻译」已由技术运维停用。');
    if (!aiCustomerLanguage(c)) return toast('请先在上方选择客户语言。');
    if (aiDraftPending.has(c.id)) return toast('正在翻译，请稍候。');
    const d = draft(c);
    if (d.translated && d.source === text) return toast(aiEnterTaken() ? '译文已在消息框上方，点击「发送」即可发出。' : '译文已在消息框上方，按 Enter 发送。');
    const targetLang = aiCustomerLanguage(c);
    const request = {};
    aiDraftPending.set(c.id, request);
    aiRefreshDraftPreview(c);
    aiRun('translate.outbound', aiOutboundInput(c, text), { customerId: c.id }).then(result => {
      if (aiDraftPending.get(c.id) === request) aiDraftPending.delete(c.id);
      const current = ui.drafts[c.id];
      const unchanged = current && current.text.trim() === text && aiCustomerLanguage(c) === targetLang;
      if (!result.ok) {
        if (!result.skipped) toast('未能取得译文，请稍后再试。');
      } else if (unchanged && aiSameText(result.text, text)) {
        toast(`这段内容已是${targetLang}，${aiEnterTaken() ? '点击「发送」直接发出' : '按 Enter 直接发送'}。`);
      } else if (unchanged) {
        current.translated = result.text;
        current.source = text;
        delete current.rewritten;
        delete current.meaning;
        persist();
        toast(`已译为${targetLang}，${aiEnterTaken() ? '点击「发送」发出译文' : '按 Enter 发送译文'}。`);
      }
      aiRefreshDraftPreview(c);
    });
  }
  // Key presses. In the message box the shortcut translates — these listeners come before the page's own one,
  // which sends on Enter, so a shortcut with Enter does not send; nothing counts while an input method composes.
  // In the panel's field, while it records, any press is the new shortcut; otherwise Enter or Space starts
  // recording there.
  document.addEventListener('keydown', event => {
    const id = event.target.id;
    if (id === 'composer-text') {
      if (event.isComposing || event.keyCode === 229) return void (aiLone.spoiled = true);
      if ($('#ai-slash-menu')) return;
      aiLoneDown(event);
      if (aiShortcutOf(event) !== aiShortcut()) return;
      event.preventDefault();
      event.stopPropagation();
      return aiTranslateByShortcut();
    }
    if (id !== 'ai-shortcut-key') return;
    if (!aiRecording) {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      return aiShortcutRecord(true);
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.isComposing || event.keyCode === 229) return;
    aiLoneDown(event);
    const combo = aiShortcutOf(event);
    if (combo) aiShortcutShow(combo);
  }, true);
  // Modifier keys pressed on their own count when the last of them is let go.
  document.addEventListener('keyup', event => {
    const id = event.target.id;
    if (id !== 'composer-text' && id !== 'ai-shortcut-key') return aiLoneReset();
    const lone = aiLoneUp(event);
    if (lone && id === 'composer-text' && lone === aiShortcut()) aiTranslateByShortcut();
    else if (lone && id === 'ai-shortcut-key' && aiRecording) aiShortcutShow(lone);
  }, true);
  // Leaving the field stops recording; the shortcut kept so far stays.
  document.addEventListener('focusout', event => {
    if (event.target.id === 'ai-shortcut-key' && aiRecording) aiShortcutRecord(false);
  });

  // ---- 改写: 3-option AI ghost bubbles in the chat stream (with inline edit & idempotent send) ----
  // Personas live on the AI page (future supervisor control). A chat writes as the persona chosen for it
  // (aiPersona on the customer: persona id or 'none'), otherwise the default. Submitting the 改写 modal
  // closes it immediately and renders 3 high-distinction draft ghost bubbles at the bottom of #messages.
  // Each ghost bubble supports selection, wa-translator-aligned inline edit (manual edit + "AI 改" minimal
  // rewrite), idempotent direct send (sticky requestId), explicit cancel, and auto-cancel on the next active send.
  const aiCandidates = new Map();
  let aiCandidateSeq = 0;
  function aiSharedPersonas() {
    const raw = Array.isArray(window.WA_SITE?.shared?.personas) ? window.WA_SITE.shared.personas : [];
    const list = raw.filter(p => p && typeof p === 'object' && p.id && p.name && p.text);
    const def = typeof window.WA_SITE?.shared?.defaultPersona === 'string' ? window.WA_SITE.shared.defaultPersona : '';
    return { list, defaultId: list.some(p => p.id === def) ? def : (list[0]?.id || '') };
  }
  // Universal team personas apply to every sub-site by default; adding sub-site personas overrides them.
  function aiEffectivePersonas(settings = aiSettings()) {
    const shared = aiSharedPersonas();
    if (settings.personas.length > 0) {
      return { source: 'personal', list: settings.personas, defaultId: settings.defaultPersona, sharedCount: shared.list.length };
    }
    if (shared.list.length > 0) {
      return { source: 'shared', list: shared.list, defaultId: shared.defaultId, sharedCount: shared.list.length };
    }
    return { source: 'none', list: [], defaultId: '', sharedCount: 0 };
  }
  function aiChatPersona(c) {
    const effective = aiEffectivePersonas();
    if (c.aiPersona === 'none') return null;
    return effective.list.find(persona => persona.id === c.aiPersona) || effective.list.find(persona => persona.id === effective.defaultId) || null;
  }
  function aiRewriteContext(c) {
    return conversationMessages(c)
      .filter(m => !m.revoked)
      .slice(-12)
      .map(m => {
        const raw = aiVoiceText(m) || (typeof openwaCaption === 'function' ? openwaCaption(c, m) : String(m.text || '')).trim();
        if (!raw || raw === openwaMediaText[m.type] || raw === '[消息]') return null;
        return { from: m.side === 'out' ? 'me' : 'customer', text: raw.slice(0, 300) };
      })
      .filter(Boolean);
  }
  function aiClearCandidates(customerId, redraw = true) {
    if (!customerId || !aiCandidates.has(customerId)) return;
    aiCandidates.delete(customerId);
    if (redraw) aiRefreshCandidates(customer(customerId));
  }
  function aiMarkCandidatesStale(customerId) {
    const batch = aiCandidates.get(customerId);
    if (!batch || batch.hasNewInbound) return;
    batch.hasNewInbound = true;
    aiRefreshCandidates(customer(customerId), false);
  }
  function aiTransferCandidates(fromId, toId) {
    if (!fromId || !toId || fromId === toId || !aiCandidates.has(fromId)) return;
    if (!aiCandidates.has(toId)) aiCandidates.set(toId, aiCandidates.get(fromId));
    aiCandidates.delete(fromId);
  }
  function aiSendingCandidateInfo(customerId) {
    const batch = aiCandidates.get(customerId);
    return batch?.sending && batch.sendingRequestId ? { requestId: batch.sendingRequestId, text: batch.sendingText } : null;
  }
  // The chip in the toolbar of the message box. Shown while the relay is in use and 改写回复 is switched on.
  function aiRewriteButton() {
    if (aiRuntime.provider !== 'server' || !aiCapEnabled('reply.rewrite')) return '';
    return `<button type="button" class="composer-chip" data-ai-rewrite aria-label="改写回复" title="按你的要求和人设生成 3 条候选回复气泡">${icon('Sparkles')}<span>改写</span></button>`;
  }
  // The dialog of the chip: keeps persona selector (managed in AI 能力), quick chips, and instruction.
  const AI_REWRITE_CHIPS = [
    ['更地道礼貌', '改写得更地道、自然礼貌，保持原意不变'],
    ['简短催单', '改写得更简短友好，温和提醒客户确认下单'],
    ['售后安抚', '语气更真诚体贴，先安抚客户情绪并清晰说明处理方案'],
  ];
  function aiRewriteOpen() {
    const c = selectedCustomer(), box = $('#composer-text'), text = box ? box.value.trim() : '';
    if (!c) return;
    if (aiRuntime.provider !== 'server') return toast('没有可用的 AI 服务，无法改写。');
    if (!aiCustomerLanguage(c)) return toast('当前会话已设为发原文，请先在上方选择目标语言。');
    if (aiCandidates.get(c.id)?.sending) return toast('候选回复正在发送，请稍候。');
    const effective = aiEffectivePersonas(), chosen = aiChatPersona(c)?.id || 'none';
    const personas = effective.list.map(persona => option(persona.id, persona.id === effective.defaultId ? `${persona.name}（默认）` : persona.name, chosen)).join('');
    const chips = AI_REWRITE_CHIPS.map(([label, prompt]) => `<button type="button" class="ai-rewrite-chip" data-ai-rewrite-chip="${esc(prompt)}">${esc(label)}</button>`).join('');
    const prevBatch = aiCandidates.get(c.id);
    const intro = text
      ? `将基于输入框内容生成 3 条${aiCustomerLanguage(c)}候选草稿气泡显示在聊天区底部，附中文意思，选定后可修改或直接发送。`
      : `输入框为空：将结合最近聊天记录生成 3 条${aiCustomerLanguage(c)}候选回复气泡显示在聊天区底部，选定后可修改或直接发送。`;
    const personaHelp = effective.list.length
      ? `${effective.source === 'shared' ? '当前使用全站通用人设（由技术运维与主管统一维护）；' : '当前使用本子站覆盖人设；'}按所选人设的身份和口吻来写，这个会话会记住你的选择。`
      : '还没有全站人设，请联系技术运维在 Tech 运维中心统一配置。';
    fidForm('改写回复', 'ai-rewrite', `<input type="hidden" name="customer" value="${esc(c.id)}">
      ${fidFormRow('人设', `<select class="fid-select" id="ai-rewrite-persona" name="persona" style="width:100%">${personas}${option('none', '不使用人设', chosen)}</select><span class="fid-field-help">${personaHelp}</span>`, 'ai-rewrite-persona')}
      ${fidFormRow('改写要求', `<div class="ai-rewrite-chips" role="group" aria-label="快捷改写指令">${chips}</div><input class="fid-input" style="width:100%" id="ai-rewrite-instruction" name="instruction" maxlength="${AI_INSTRUCTION_MAX}" value="${esc(prevBatch?.instruction || '')}" placeholder="点选上方常用指令，或自行输入：例如更热情一点、更简短">`, 'ai-rewrite-instruction', true)}
      <p class="fid-field-help">${esc(intro)}</p>`, '生成候选');
  }
  fidForms['ai-rewrite-form'] = (f, v) => {
    const c = customer(v('customer')), instruction = v('instruction').replace(/\s+/g, ' ');
    if (!c) return;
    if (!instruction) return error('请填写改写要求，例如：更热情一点。');
    const persona = aiEffectivePersonas().list.find(item => item.id === v('persona')) || null;
    if ((persona?.id || 'none') !== (aiChatPersona(c)?.id || 'none')) {
      c.aiPersona = persona?.id || 'none';
      persist();
    }
    const text = ($('#composer-text')?.value ?? draft(c).text ?? '').trim();
    close();
    aiGenerateCandidates(c, { text, instruction, persona });
  };

  function aiGenerateCandidates(c, { text, instruction, persona }) {
    const targetLang = aiCustomerLanguage(c);
    if (!c || !targetLang || !instruction) return;
    const seq = ++aiCandidateSeq;
    const batch = {
      seq,
      loading: true,
      error: '',
      personaId: persona?.id || 'none',
      personaName: persona?.name || '',
      targetLang,
      sourceText: text,
      instruction,
      selected: 0,
      editing: false,
      editPending: false,
      editError: '',
      sending: false,
      sendingRequestId: '',
      sendingText: '',
      sendError: '',
      hasNewInbound: false,
      options: [],
    };
    aiCandidates.set(c.id, batch);
    aiRefreshCandidates(c, true);
    aiRun('reply.rewrite', {
      count: 3,
      text,
      to: targetLang,
      instruction,
      persona: persona?.text || '',
      previewLanguage: aiSettings().readLanguage,
      context: aiRewriteContext(c),
      notes: String(c.notes || '').trim().slice(0, 600),
    }, { customerId: c.id }).then(result => {
      const current = aiCandidates.get(c.id);
      if (!current || current.seq !== seq) return;
      current.loading = false;
      const list = Array.isArray(result.options) && result.options.length
        ? result.options
        : result.ok && result.text ? [{ label: '推荐方案', text: result.text, preview: result.preview || '' }] : [];
      if (!result.ok || !list.length) {
        current.error = result.skipped ? 'AI 改写功能当前不可用。' : '未能生成候选回复，请重试。';
      } else {
        current.options = list.slice(0, 3).map((item, idx) => ({
          label: String(item.label || '').trim() || `方案 ${idx + 1}`,
          text: String(item.text || '').trim(),
          aiText: String(item.text || '').trim(),
          preview: String(item.preview || '').trim(),
          zhStale: false,
          editHow: '',
          requestId: '',
          requestText: '',
        }));
        current.selected = 0;
      }
      aiRefreshCandidates(c, true);
    });
  }

  function aiCandidatesHTML(c) {
    const batch = c && aiCandidates.get(c.id);
    if (!batch) return '';
    const selfAv = typeof openwaSelfAvatar === 'function' ? openwaSelfAvatar(c, 'msg-avatar') : '';
    const personaNote = batch.personaName ? ` · ${esc(batch.personaName)}` : '';
    if (batch.loading) {
      return `<div class="ai-ghost-wrap is-loading" data-ai-ghost="${esc(c.id)}" role="region" aria-label="AI 候选回复生成中">
        <div class="ai-ghost-row">
          ${selfAv}
          <div class="ai-ghost-card is-loading-card">
            <div class="ai-ghost-loading-body"><span class="ai-ghost-dot" aria-hidden="true"></span><span>正在生成 3 条${esc(batch.targetLang)}草稿气泡…</span></div>
          </div>
        </div>
        <div class="ai-ghost-actions">
          <button type="button" class="ai-ghost-btn ghost" data-ai-ghost-act="cancel">${icon('X')}<span>取消</span></button>
        </div>
      </div>`;
    }
    if (batch.error || !batch.options.length) {
      return `<div class="ai-ghost-wrap is-error" data-ai-ghost="${esc(c.id)}" role="region" aria-label="AI 候选回复生成失败">
        <div class="ai-ghost-row">
          ${selfAv}
          <div class="ai-ghost-card is-error-card">
            <div class="ai-ghost-err">${esc(batch.error || '未能生成候选回复，请重试。')}</div>
          </div>
        </div>
        <div class="ai-ghost-actions">
          <button type="button" class="ai-ghost-btn" data-ai-ghost-act="retry">${icon('RefreshCw')}<span>重试</span></button>
          <button type="button" class="ai-ghost-btn ghost" data-ai-ghost-act="cancel">${icon('X')}<span>取消</span></button>
        </div>
      </div>`;
    }
    const selIdx = Math.max(0, Math.min(batch.selected, batch.options.length - 1));
    batch.selected = selIdx;
    const busy = batch.sending || batch.editPending;
    const staleBanner = batch.hasNewInbound
      ? `<div class="ai-ghost-stale" role="status">${icon('AlertCircle')}<span>客户刚发来新消息，可点「重新生成」或直接发送当前方案</span></div>`
      : '';
    const cards = batch.options.map((opt, idx) => {
      const active = idx === selIdx;
      const isEditing = active && batch.editing;
      const numLabel = idx === 0 ? '方案 1 · 推荐' : `方案 ${idx + 1}`;
      const previewBlock = opt.preview
        ? `<div class="ai-ghost-preview${opt.zhStale ? ' is-stale' : ''}"><span class="ai-ghost-preview-label">${icon('Languages')}${opt.zhStale ? '改前译文' : '译文'}</span><div class="ai-ghost-preview-text">${esc(opt.preview)}</div></div>`
        : '';
      const bodyHTML = isEditing
        ? `<div class="ai-ghost-editor">
            <textarea id="ai-ghost-edit-text" class="ai-ghost-ta" rows="3" aria-label="编辑候选回复" ${batch.editPending ? 'disabled' : ''}>${esc(opt.text)}</textarea>
            <div class="ai-ghost-erow">
              <input id="ai-ghost-edit-how" class="ai-ghost-how" type="text" maxlength="${AI_INSTRUCTION_MAX}" value="${esc(opt.editHow || '')}" placeholder="哪里要改？（如：更短一点、去掉最后一句）" ${batch.editPending ? 'disabled' : ''}>
              <button type="button" class="ai-ghost-mini ai" data-ai-ghost-act="ai-edit" ${batch.editPending ? 'disabled' : ''}>${batch.editPending ? '改写中…' : 'AI 改'}</button>
              <button type="button" class="ai-ghost-mini done" data-ai-ghost-act="edit-done" ${batch.editPending ? 'disabled' : ''}>完成</button>
            </div>
            ${batch.editError ? `<div class="ai-ghost-edit-err">${esc(batch.editError)}</div>` : ''}
          </div>`
        : `<div class="ai-ghost-text">${esc(opt.text)}</div>${previewBlock}`;
      return `<div class="ai-ghost-row${isEditing ? ' is-editing' : ''}">
        ${selfAv}
        <div class="ai-ghost-card${active ? ' is-selected' : ''}${isEditing ? ' is-editing' : ''}" data-ai-ghost-opt="${idx}" role="radio" aria-checked="${active}" tabindex="${batch.sending ? '-1' : '0'}">
          <div class="ai-ghost-card-head">
            <span class="ai-ghost-radio" aria-hidden="true">${active ? '✓' : ''}</span>
            <span class="ai-ghost-opt-num">${numLabel}</span>
            <span class="ai-ghost-opt-label">${esc(opt.label)}</span>
            <span class="ai-ghost-draft-pill">${active ? '已选草稿' : '未发送'}</span>
          </div>
          ${bodyHTML}
        </div>
      </div>`;
    }).join('');
    const errHTML = batch.sendError ? `<div class="ai-ghost-err ai-ghost-send-err" role="alert">${esc(batch.sendError)}</div>` : '';
    return `<div class="ai-ghost-wrap" data-ai-ghost="${esc(c.id)}" role="region" aria-label="AI 候选草稿气泡（未发送）">
      <div class="ai-ghost-bar">
        <span class="ai-ghost-bar-note">${icon('Sparkles')}<span>AI 候选草稿（未发送）· ${esc(batch.targetLang)}${personaNote}</span></span>
        <button type="button" class="ai-ghost-link" data-ai-ghost-act="retry" ${busy ? 'disabled' : ''}>重新生成</button>
      </div>
      ${staleBanner}
      <div class="ai-ghost-list" role="radiogroup" aria-label="选择一条候选回复">${cards}</div>
      ${errHTML}
      <div class="ai-ghost-actions" title="下一次主动发送消息时自动取消候选草稿">
        <button type="button" class="ai-ghost-btn" data-ai-ghost-act="${batch.editing ? 'edit-done' : 'edit'}" ${busy ? 'disabled' : ''}>${icon(batch.editing ? 'Check' : 'SquarePen')}<span>${batch.editing ? '完成修改' : '修改'}</span></button>
        <button type="button" class="ai-ghost-btn send" data-ai-ghost-act="send" ${busy ? 'disabled' : ''}>${icon('Send')}<span>${batch.sending ? '发送中…' : `发送方案 ${selIdx + 1}`}</span></button>
        <button type="button" class="ai-ghost-btn ghost" data-ai-ghost-act="cancel" ${batch.sending ? 'disabled' : ''}>${icon('X')}<span>取消</span></button>
      </div>
    </div>`;
  }

  function aiRefreshCandidates(c, scrollToEnd = false) {
    const slot = $('#ai-candidates-slot');
    if (!c || ui.view !== 'inbox' || !slot || slot.dataset.customer !== c.id) return;
    slot.innerHTML = aiCandidatesHTML(c);
    paintIcons(slot);
    const ta = $('#ai-ghost-edit-text');
    if (ta) ta.style.height = Math.min(220, Math.max(66, ta.scrollHeight + 4)) + 'px';
    if (scrollToEnd && typeof openwaShowEnd === 'function') requestAnimationFrame(openwaShowEnd);
  }

  function aiGhostCommitEditor(batch) {
    const opt = batch?.options?.[batch.selected];
    const ta = $('#ai-ghost-edit-text');
    const how = $('#ai-ghost-edit-how');
    if (opt && ta) {
      if (ta.value !== opt.text) {
        opt.text = ta.value;
        if (opt.text !== opt.aiText) opt.zhStale = true;
        if (opt.text.trim() !== opt.requestText) { opt.requestId = ''; opt.requestText = ''; }
      }
    }
    if (opt && how) opt.editHow = how.value;
  }

  function aiGhostSelect(c, idx) {
    const batch = c && aiCandidates.get(c.id);
    if (!batch || batch.loading || batch.sending || batch.editPending) return;
    if (idx < 0 || idx >= batch.options.length) return;
    if (batch.selected === idx) return;
    if (batch.editing) {
      aiGhostCommitEditor(batch);
      batch.editing = false;
      batch.editError = '';
    }
    batch.selected = idx;
    batch.sendError = '';
    aiRefreshCandidates(c, false);
  }

  function aiGhostEditStart(c) {
    const batch = c && aiCandidates.get(c.id);
    if (!batch || batch.loading || batch.sending || batch.editPending || !batch.options.length) return;
    batch.editing = true;
    batch.editError = '';
    batch.sendError = '';
    aiRefreshCandidates(c, true);
    const ta = $('#ai-ghost-edit-text');
    if (ta) {
      ta.focus({ preventScroll: true });
      ta.setSelectionRange(ta.value.length, ta.value.length);
    }
  }

  function aiGhostEditDone(c) {
    const batch = c && aiCandidates.get(c.id);
    if (!batch || !batch.editing || batch.editPending) return;
    aiGhostCommitEditor(batch);
    batch.editing = false;
    batch.editError = '';
    aiRefreshCandidates(c, false);
  }

  function aiGhostAiEdit(c) {
    const batch = c && aiCandidates.get(c.id);
    if (!batch || !batch.editing || batch.sending || batch.editPending) return;
    aiGhostCommitEditor(batch);
    const opt = batch.options[batch.selected];
    if (!opt) return;
    const how = String(opt.editHow || '').replace(/\s+/g, ' ').trim();
    if (!how) { $('#ai-ghost-edit-how')?.focus(); return; }
    const text = String(opt.text || '').trim();
    if (!text) return toast('当前候选内容为空，无法让 AI 修改。');
    const persona = aiEffectivePersonas().list.find(item => item.id === batch.personaId) || null;
    const seq = batch.seq;
    batch.editPending = true;
    batch.editError = '';
    aiRefreshCandidates(c, false);
    aiRun('reply.rewrite', {
      count: 1,
      text,
      to: batch.targetLang,
      instruction: how,
      persona: persona?.text || '',
      previewLanguage: aiSettings().readLanguage,
    }, { customerId: c.id }).then(result => {
      const current = aiCandidates.get(c.id);
      if (!current || current.seq !== seq) return;
      current.editPending = false;
      const target = current.options[current.selected];
      if (!result.ok || !result.text || !target) {
        current.editError = 'AI 局部改写失败，可重试或直接手动修改。';
      } else {
        target.text = result.text;
        target.aiText = result.text;
        if (result.preview) target.preview = result.preview;
        target.zhStale = false;
        target.editHow = '';
        target.requestId = '';
        target.requestText = '';
      }
      aiRefreshCandidates(c, false);
      $('#ai-ghost-edit-how')?.focus({ preventScroll: true });
    });
  }

  async function aiGhostSend(c) {
    const batch = c && aiCandidates.get(c.id);
    if (!batch || batch.loading || batch.sending || batch.editPending || !batch.options.length) return;
    if (batch.editing) aiGhostCommitEditor(batch);
    const opt = batch.options[batch.selected];
    const finalText = String(opt?.text || '').trim();
    if (!finalText) return toast('选中的候选内容为空，请先输入内容。');
    // Sticky per-option idempotency key: identical text retries always reuse the same requestId.
    if (!opt.requestId || opt.requestText !== finalText) {
      opt.requestId = nextId('r');
      opt.requestText = finalText;
    }
    const seq = batch.seq;
    batch.sending = true;
    batch.sendingRequestId = opt.requestId;
    batch.sendingText = finalText;
    batch.sendError = '';
    batch.editing = false;
    aiRefreshCandidates(c, false);
    const res = typeof openwaSendDirect === 'function'
      ? await openwaSendDirect(c, { text: finalText, requestId: opt.requestId, preview: opt.preview, zhStale: opt.zhStale, sourceText: batch.sourceText })
      : { ok: false, error: 'unavailable', message: '发送通道不可用。' };
    const current = aiCandidates.get(c.id);
    if (!current || current.seq !== seq) return;
    if (res.ok) {
      aiCandidates.delete(c.id);
      if (typeof openwaRefresh === 'function') openwaRefresh();
      else render();
      if (ui.view === 'inbox' && selectedCustomer() === c && typeof openwaShowEnd === 'function') requestAnimationFrame(openwaShowEnd);
      return;
    }
    current.sending = false;
    current.sendingRequestId = '';
    current.sendingText = '';
    if (res.error === 'request-conflict') { opt.requestId = ''; opt.requestText = ''; }
    current.sendError = res.message || '发送失败，可重试。';
    aiRefreshCandidates(c, true);
    toast(current.sendError);
  }

  function aiGhostRegenerate(c) {
    const batch = c && aiCandidates.get(c.id);
    if (!batch || batch.sending || batch.editPending) return;
    const persona = aiEffectivePersonas().list.find(item => item.id === batch.personaId) || null;
    aiGenerateCandidates(c, { text: batch.sourceText, instruction: batch.instruction, persona });
  }

  // Append live AI candidate ghost bubbles at the end of #messages (inbox only; never inside archived snapshots).
  const aiBaseMessagesHTML = messagesHTML;
  messagesHTML = function(c, opts) {
    const html = aiBaseMessagesHTML(c, opts);
    if (opts?.list) return html;
    return html + `<div id="ai-candidates-slot" data-customer="${esc(c.id)}">${aiCandidatesHTML(c)}</div>`;
  };
  // Legacy translation-preview hook kept clean for normal outbound translations.
  const aiBasePreview = previewHTML;
  previewHTML = function(c) {
    const pending = c && aiDraftPending.get(c.id);
    const lang = aiCustomerLanguage(c);
    if (pending) {
      return `<div class="translation-preview is-pending" role="status" aria-live="polite"><small>${icon('LoaderCircle')}<span>${pending.rewrite ? `正在改写为${esc(lang || '目标语言')}…` : `正在翻译为${esc(lang || '目标语言')}…`}</span></small><div class="ai-trans-skeleton" aria-hidden="true"><span></span><span></span></div></div>`;
    }
    const d = draft(c), html = aiBasePreview(c);
    if (!d.translated || d.rewritten !== d.translated) return html;
    return html.replace(`<small>发送前预览 · ${esc(lang)}译文</small>${esc(d.translated)}</div>`,
      () => `<small>改写后 · ${esc(lang)}</small>${esc(d.translated)}${d.meaning ? `<span class="ai-rewrite-meaning"><b>意思</b>${esc(d.meaning)}</span>` : ''}</div>`);
  };

  // The personas on the AI page: a table that names the default, and the dialog that adds or edits one. The first
  // persona becomes the default; when the default is deleted the first of the others takes its place, and a chat
  // that had chosen a deleted persona writes as the default.
  function aiPersonaRows(settings) {
    const effective = aiEffectivePersonas(settings);
    if (effective.source === 'shared') {
      return effective.list.map(persona => `<tr>
        <td><strong>${esc(persona.name)}</strong> <span class="fid-shared-badge">全站通用</span></td>
        <td><span class="fid-ai-persona-text">${esc(persona.text.replace(/\s+/g, ' ').slice(0, 120))}</span></td>
        <td>${persona.id === effective.defaultId ? '<span class="lc-pill ok">默认</span>' : '<span class="fid-small-note">—</span>'}</td>
        <td>${fidButton('复制为覆盖', 'aiPersonaCopyShared', 'Copy', 'slim', fidActionID(persona.id))}</td>
      </tr>`).join('');
    }
    return settings.personas.map(persona => `<tr>
        <td><strong>${esc(persona.name)}</strong></td>
        <td><span class="fid-ai-persona-text">${esc(persona.text.replace(/\s+/g, ' ').slice(0, 120))}</span></td>
        <td>${persona.id === settings.defaultPersona ? '<span class="lc-pill ok">默认</span>' : fidButton('设为默认', 'aiPersonaDefault', '', 'slim', fidActionID(persona.id))}</td>
        <td><div class="fid-icon-actions">${fidIcon('编辑人设' + persona.name, 'aiPersonaEdit', 'SquarePen', persona.id)}${fidIcon('删除人设' + persona.name, 'aiPersonaDelete', 'Trash2', persona.id, 'fid-danger')}</div></td>
      </tr>`).join('');
  }
  function aiPersonaEdit(id) {
    const settings = aiSettings(), persona = settings.personas.find(item => item.id === id);
    if (!persona && settings.personas.length >= AI_PERSONAS_MAX) return toast(`最多可以建 ${AI_PERSONAS_MAX} 个人设。`);
    fidForm(persona ? '编辑人设' : '添加人设', 'ai-persona', `<input type="hidden" name="id" value="${esc(persona?.id || '')}">
      ${fidFormRow('名称', fidCountField('ai-persona-name', 'name', persona?.name || '', AI_PERSONA_NAME_MAX, '例如：外贸销售小王', true), 'ai-persona-name', true)}
      ${fidFormRow('人设内容', `<textarea class="fid-input ai-persona-text" id="ai-persona-text" name="text" rows="12" maxlength="${AI_PERSONA_MAX}" style="width:100%">${esc(persona ? persona.text : AI_PERSONA_TEMPLATE)}</textarea><span class="fid-field-help">按每一项填写，用不到的项可以删掉，最多 ${AI_PERSONA_MAX} 字。改写时 AI 以这个身份和口吻来写，不会自行报价：报价请用「报价」选择。</span>`, 'ai-persona-text', true)}`, '保 存', { wide: true });
  }
  fidForms['ai-persona-form'] = (f, v) => {
    const settings = aiSettings(), id = v('id'), persona = settings.personas.find(item => item.id === id), name = v('name'), text = v('text');
    if (id && !persona) return close();
    if (!name) return error('请填写人设名称。');
    if (settings.personas.some(item => item !== persona && item.name.toLowerCase() === name.toLowerCase())) return error('已有同名的人设，请换一个名称。');
    if (!text) return error('请填写人设内容。');
    if (!persona && settings.personas.length >= AI_PERSONAS_MAX) return error(`最多可以建 ${AI_PERSONAS_MAX} 个人设。`);
    const values = { name: name.slice(0, AI_PERSONA_NAME_MAX), text: text.slice(0, AI_PERSONA_MAX) };
    if (persona) Object.assign(persona, values);
    else settings.personas.push({ id: nextId('persona'), ...values });
    if (!settings.defaultPersona) settings.defaultPersona = settings.personas[0].id;
    persist();
    close();
    render();
    toast(persona ? '人设已保存。' : `人设「${values.name}」已添加。`);
  };
  Object.assign(fidActions, {
    aiPersonaAdd: () => aiPersonaEdit(''),
    aiPersonaEdit,
    aiPersonaCopyShared: id => {
      const settings = aiSettings(), shared = aiSharedPersonas().list.find(item => item.id === id);
      if (!shared) return;
      if (settings.personas.length >= AI_PERSONAS_MAX) return toast(`最多可以建 ${AI_PERSONAS_MAX} 个人设。`);
      const copy = { id: nextId('persona'), name: shared.name.slice(0, AI_PERSONA_NAME_MAX), text: shared.text.slice(0, AI_PERSONA_MAX) };
      settings.personas.push(copy);
      if (!settings.defaultPersona) settings.defaultPersona = copy.id;
      persist();
      render();
      aiPersonaEdit(copy.id);
      toast(`已复制「${shared.name}」为本子站覆盖人设，可按需修改。`);
    },
    aiPersonaResetShared: () => {
      const shared = aiSharedPersonas();
      if (!aiSettings().personas.length || !shared.list.length) return;
      fidConfirm('恢复使用全站通用人设', `将清空本子站自定义的 ${aiSettings().personas.length} 个人设，并自动恢复使用全站通用人设（共 ${shared.list.length} 个）。确认恢复？`, 'aiPersonaResetSharedDo', '', 'danger');
    },
    aiPersonaResetSharedDo: () => {
      const settings = aiSettings();
      close();
      settings.personas = [];
      settings.defaultPersona = '';
      persist();
      render();
      toast('已清空本子站覆盖，恢复使用全站通用人设。');
    },
    aiPersonaDefault: id => {
      const settings = aiSettings(), persona = settings.personas.find(item => item.id === id);
      if (!persona) return;
      settings.defaultPersona = persona.id;
      persist();
      render();
      toast(`「${persona.name}」已设为默认人设。`);
    },
    aiPersonaDelete: id => {
      const persona = aiSettings().personas.find(item => item.id === id);
      if (persona) fidConfirm('删除人设', `删除人设「${persona.name}」？选择了它的会话改用默认人设。`, 'aiPersonaDeleteDo', persona.id, 'danger');
    },
    aiPersonaDeleteDo: id => {
      const settings = aiSettings(), persona = settings.personas.find(item => item.id === id);
      close();
      if (!persona) return;
      settings.personas = settings.personas.filter(item => item !== persona);
      if (settings.defaultPersona === persona.id) settings.defaultPersona = settings.personas[0]?.id || '';
      persist();
      render();
      toast(`人设「${persona.name}」已删除${!settings.personas.length && aiSharedPersonas().list.length ? '，已自动恢复全站通用人设' : ''}。`);
    },
  });

  function renderAiPage() {
    // AI configuration moved out of the agent workspace into the dedicated Tech Ops Console.
    if (window.WA_SITE?.user?.role === 'agent') {
      if (Array.isArray(ui.tabs)) ui.tabs = ui.tabs.filter(tab => tab !== 'ai');
      setTimeout(() => navigate('inbox', 'replace'), 0);
      return '';
    }
    const settings = aiSettings();
    const capabilityName = id => AI_CAPABILITIES.find(item => item.id === id)?.name || id;
    const relay = aiRuntime.provider === 'server';
    const voice = Boolean(aiRuntime.status?.voice?.configured);
    const providerNote = relay
      ? '由本站服务器中转调用模型服务，密钥只保存在服务器，不进入浏览器。'
      : aiRuntime.status
        ? '服务器尚未配置可用的模型服务，翻译暂不可用。'
        : '当前页面没有连接服务器，翻译不可用。';
    const capabilityRows = AI_CAPABILITIES.map(({ id, name, description }) => {
      const total = settings.totals[id], on = settings.enabled[id];
      return `<tr>
        <td><strong>${esc(name)}</strong><small>${esc(id)}</small></td>
        <td>${esc(description)}</td>
        <td><label class="fid-ai-switch"><input type="checkbox" role="switch" id="fid-ai-${esc(id.replace('.', '-'))}" data-ai-capability="${esc(id)}" ${on ? 'checked' : ''} aria-label="${esc(name)}">${on ? '已启用' : '已停用'}</label></td>
        <td>${total.calls}</td><td>${total.inputChars}</td><td>${total.outputChars}</td>
      </tr>`;
    }).join('');
    const usageRows = settings.usage.slice(0, AI_USAGE_SHOWN).map(entry => `<tr>
        <td>${esc(fidDate(entry.at))}</td><td>${esc(capabilityName(entry.capability))}</td>
        <td>${esc(customer(entry.customerId)?.name || '—')}</td><td>${esc(member(entry.by)?.name || '—')}</td>
        <td>${entry.inputChars}</td><td>${entry.outputChars}</td>
        <td><span class="lc-pill ${entry.ok ? 'ok' : 'warn'}">${entry.ok ? '成功' : '无结果'}</span></td>
      </tr>`).join('');
    return `<section class="fid-page"><div class="fid-panel fid-ai">
      ${fidHead('AI 能力', '翻译等 AI 功能都经由同一个接入点调用，每次调用记录一条用量。')}
      <div class="fid-ai-provider"><strong>当前接入</strong><span class="lc-pill ${relay ? 'ok' : 'warn'}">${esc(relay ? `${aiRuntime.status.provider} · ${aiRuntime.status.model}` : '未连接')}</span><span>${providerNote}</span></div>
      <div class="fid-ai-provider"><strong>语音服务</strong><span class="lc-pill ${voice ? 'ok' : 'warn'}">${esc(voice ? `${aiRuntime.status.voice.provider} · ${aiRuntime.status.voice.model}` : '未连接')}</span><span>${voice ? '语音消息由本站服务器交给语音服务转成文字，每条语音只转一次。' : '服务器尚未配置语音服务，语音转文字暂不可用。'}</span></div>
      <div class="fid-ai-provider"><strong>译文语言</strong><select class="fid-select" data-ai-setting="readLanguage" aria-label="译文语言">${AI_READ_LANGUAGES.map(language => option(language, language, settings.readLanguage)).join('')}</select><span>客户发来的消息译为这种语言，显示在原文下方；只对之后收到的消息生效。</span></div>
      <div class="fid-ai-provider"><strong>回复语气</strong><select class="fid-select" data-ai-setting="tone" aria-label="回复语气">${AI_TONES.map(([value, label]) => option(value, label, settings.tone)).join('')}</select><span>把你的回复译给客户时采用的语气。</span></div>
      <div class="fid-ai-provider fid-ai-business"><strong>业务说明</strong><textarea class="fid-input" data-ai-setting="business" aria-label="业务说明" maxlength="${AI_BUSINESS_MAX}" rows="2" placeholder="选填，例如：我们向美国和波多黎各的小型餐饮企业销售厨房设备。">${esc(settings.business)}</textarea><span>选填。翻译回复时一并提供给模型，让用词贴合你的业务；同时提供的还有该会话最近 6 条消息。</span></div>
      <div class="fid-ai-provider"><strong>发送保护</strong><label class="fid-ai-switch"><input type="checkbox" role="switch" data-ai-setting="sendGuard" ${settings.sendGuard ? 'checked' : ''} aria-label="发送保护">${settings.sendGuard ? '已开启' : '已关闭'}</label><span>开启后，不是客户语言的回复不会直接发出：第一次按 Enter 先翻译，确认译文后再按一次发送。也可在输入框旁切换。</span></div>
      <h2>人设</h2>
      ${(() => {
        const eff = aiEffectivePersonas(settings);
        if (eff.source === 'shared') {
          return `<div class="price-shared-banner"><strong>当前使用全站通用人设</strong><span>由主站统一维护（共 ${eff.list.length} 个），全站所有子站自动生效；如需在本子站单独微调，可点击右侧「复制为覆盖」或下方「添加本子站覆盖人设」。</span></div>`;
        }
        if (eff.source === 'personal' && eff.sharedCount > 0) {
          return `<div class="price-shared-banner is-override"><strong>本子站已使用自定义人设覆盖全站通用人设</strong><span>当前「改写」按下方本子站人设生效（共 ${eff.list.length} 个）；清空全部个人人设后将自动恢复全站通用人设（共 ${eff.sharedCount} 个）。</span></div>`;
        }
        return '';
      })()}
      <p class="fid-field-help">点击消息框上方的「改写」，AI 以所选人设的身份和口吻在聊天区生成 3 条候选草稿气泡。全站通用人设默认对所有子站生效，子站也可自建人设进行覆盖。翻译回复不使用人设。</p>
      ${fidTable('fid-ai-personas', ['名称', '内容', '默认', '操作'], aiPersonaRows(settings), '还没有人设。可在主管主站设置全站通用人设，或点击「添加人设」创建本子站专属人设。')}
      <div class="fid-actions">${fidButton(aiEffectivePersonas(settings).source === 'shared' ? '添加本子站覆盖人设' : '添加人设', 'aiPersonaAdd', 'Plus', 'tint', settings.personas.length >= AI_PERSONAS_MAX ? 'disabled' : '')}${settings.personas.length > 0 && aiSharedPersonas().list.length > 0 ? fidButton('恢复全站通用人设', 'aiPersonaResetShared', 'RotateCcw') : ''}</div>
      <h2>能力清单</h2>
      ${fidTable('fid-ai-capabilities', ['能力', '说明', '状态', '调用次数', '输入字符', '输出字符'], capabilityRows)}
      <p class="fid-field-help">停用后该能力不再被调用，也不产生用量记录。</p>
      <h2>最近调用</h2>
      ${fidTable('fid-ai-usage', ['时间', '能力', '客户', '操作人', '输入字符', '输出字符', '结果'], usageRows, '暂无调用记录。收到客户消息或翻译回复后，这里会出现记录。')}
      <p class="fid-field-help">显示最近 ${AI_USAGE_SHOWN} 次调用，最多保留 ${AI_USAGE_KEPT} 条；累计数见上表。</p>
    </div></section>`;
  }

  // ---- the customer's language ----
  // The choice in the toolbar of a conversation: defaults to English at read time, switchable to any language or no translation.
  function aiLanguagePicker(c) {
    const explicit = aiExplicitLanguage(c);
    const current = aiCustomerLanguage(c);
    const listed = !current || AI_CUSTOMER_LANGUAGES.includes(current) ? AI_CUSTOMER_LANGUAGES : [current, ...AI_CUSTOMER_LANGUAGES];
    const defaultOpt = !explicit ? option('', '英语（默认）', '') : '';
    const opts = listed.map(language => option(language, language, explicit ? current : '')).join('');
    return `<label class="ai-language-pick" title="客户语言（默认英语，可随时切换）">${icon('Languages')}<span class="sr-only">客户语言</span><select class="fid-select" data-ai-language="${esc(c.id)}" aria-label="客户语言">${defaultOpt}${opts}${option(AI_NO_LANGUAGE, '不翻译（发原文）', current ? '' : AI_NO_LANGUAGE)}${option('__other', '其他语言…', '')}</select></label>${aiShortcutGear()}`;
  }
  // Lightweight non-blocking mismatch hint for chats still on unlocked default English when the customer writes in
  // Chinese or another clear non-English language. Clicking either button locks the chat's language and dismisses it.
  const AI_SPANISH_WORDS = /\b(hola|gracias|buenos|buenas|saludos|disculpa|quiero|necesito|cuanto|cuánto|precio|envio|envío|pueden|puede|por\s+favor|nevera|tengo|estoy|tambien|también|donde|dónde|como|cómo|querida|querido|feliz|navidad|están|estan|para|pero|siempre|cuando)\b/gi;
  const AI_PORTUGUESE_WORDS = /\b(olá|ola|obrigado|obrigada|você|voce|preço|bom\s+dia|boa\s+tarde|tudo\s+bem|quanto\s+custa|preciso|entrega)\b/gi;
  const AI_FRENCH_WORDS = /\b(bonjour|bonsoir|merci|combien|livraison|voudrais|besoin|pouvez|tarif|commande|salut|aujourd'hui|ça)\b/gi;
  const AI_GERMAN_WORDS = /\b(guten\s+tag|hallo|danke|bitte|wie\s+viel|können|möchte|lieferung|bestellung|versand)\b/gi;
  function aiDetectMismatch(c) {
    if (!c || aiExplicitLanguage(c)) return null;
    const list = (data.messages[c.id] || []).slice(-12).reverse();
    let snippet = '';
    for (const m of list) {
      if (m.side !== 'in' || m.revoked) continue;
      const raw = aiVoiceText(m) || String(m.text || '').trim();
      if (!raw || raw === openwaMediaText[m.type] || raw === '[消息]' || aiGuardNeutral(raw)) continue;
      snippet = raw;
      break;
    }
    if (!snippet) return null;
    const count = rx => (snippet.match(rx) || []).length;
    const distinct = rx => new Set((snippet.match(rx) || []).map(w => w.toLowerCase())).size;
    if (count(/[\u3040-\u30FF]/g) >= 2) return { label: '疑似日语消息', target: '日语', action: '切为日语' };
    if (count(/[\uAC00-\uD7AF]/g) >= 2) return { label: '疑似韩语消息', target: '韩语', action: '切为韩语' };
    if (count(/[\u4E00-\u9FFF]/g) >= 2) return { label: '对方发的是中文', target: AI_NO_LANGUAGE, action: '切为发原文' };
    if (count(/[\u0400-\u04FF]/g) >= 3) return { label: '疑似俄语消息', target: '俄语', action: '切为俄语' };
    if (count(/[\u0600-\u06FF]/g) >= 3) return { label: '疑似阿拉伯语消息', target: '阿拉伯语', action: '切为阿拉伯语' };
    const ptHits = distinct(AI_PORTUGUESE_WORDS);
    if (/[ãõÃÕ]/.test(snippet) || (/[çÇ]/.test(snippet) && ptHits >= 1) || ptHits >= 2) return { label: '疑似葡萄牙语消息', target: '葡萄牙语', action: '切为葡萄牙语' };
    const esHits = distinct(AI_SPANISH_WORDS);
    if (/[¿¡ñÑ]/.test(snippet) || (/[áéíóúüÁÉÍÓÚÜ]/.test(snippet) && esHits >= 1) || esHits >= 2) return { label: '疑似西班牙语消息', target: '西班牙语', action: '切为西班牙语' };
    if (distinct(AI_FRENCH_WORDS) >= 2) return { label: '疑似法语消息', target: '法语', action: '切为法语' };
    if (/ß/.test(snippet) || distinct(AI_GERMAN_WORDS) >= 2) return { label: '疑似德语消息', target: '德语', action: '切为德语' };
    return null;
  }
  function aiLanguageMismatchHTML(c) {
    const hit = aiDetectMismatch(c);
    if (!hit) return '';
    return `<div class="ai-lang-mismatch" role="status"><span>${icon('Languages')}${esc(hit.label)}，当前默认按英语回复</span><button type="button" class="ai-mismatch-btn is-primary" data-ai-lang-quick="${esc(hit.target)}" data-customer="${esc(c.id)}">${esc(hit.action)}</button><button type="button" class="ai-mismatch-btn" data-ai-lang-quick="${AI_DEFAULT_LANGUAGE}" data-customer="${esc(c.id)}">保持英语</button></div>`;
  }
  // Sets the customer's language ('none' for explicit opt-out, '' for read-time default). A translation made for another
  // language no longer fits the draft, so the draft goes back to what was typed.
  function aiSetLanguage(c, language) {
    const next = language === AI_NO_LANGUAGE ? AI_NO_LANGUAGE : String(language || '').trim();
    const effective = next === AI_NO_LANGUAGE ? '' : (next || AI_DEFAULT_LANGUAGE);
    if (c.language === next && aiCustomerLanguage(c) === effective) return;
    c.language = next;
    const d = ui.drafts[c.id];
    if (d) {
      Object.assign(d, { translated: '', source: '' });
      delete d.rewritten;
      delete d.meaning;
    }
    aiDraftPending.delete(c.id);
    lcLog(c.id, 'profile', next === AI_NO_LANGUAGE ? '客户语言设为不翻译（发原文）' : `客户语言设为${effective}`);
    persist();
    render();
    toast(next === AI_NO_LANGUAGE ? '已设为不翻译，回复将按原文直接发送。' : `客户语言已设为${effective}，回复会先译为${effective}。`);
  }
  fidForms['ai-language-form'] = (f, v) => {
    const c = customer(v('customer')), language = v('language').replace(/\s+/g, ' ').trim();
    if (!c) return;
    if (!AI_LANGUAGE_NAME.test(language) || language === '其他') return error('请填写语言的名称，例如 希腊语；只能包含文字、空格和括号。');
    close();
    aiSetLanguage(c, language);
  };

  document.addEventListener('change', event => {
    if (event.target.dataset?.aiLanguage) {
      const c = customer(event.target.dataset.aiLanguage), value = event.target.value;
      if (!c) return;
      if (value !== '__other') return aiSetLanguage(c, value);
      // Another language: asked for by name; the choice shows the current language again until it is given.
      event.target.value = aiExplicitLanguage(c);
      fidForm('其他语言', 'ai-language', `<input type="hidden" name="customer" value="${esc(c.id)}">${fidFormRow('语言名称', `<input class="fid-input" style="width:100%" name="language" maxlength="40" placeholder="例如 希腊语">`)}<p class="fid-field-help">回复会先译为这种语言，确认后再发送。</p>`);
      return;
    }
    if (event.target.dataset?.aiSetting === 'readLanguage') {
      aiSettings().readLanguage = event.target.value;
      persist();
      render();
      toast(`译文语言已设为 ${aiSettings().readLanguage}。`);
      return;
    }
    if (event.target.dataset?.aiSetting === 'tone') {
      aiSettings().tone = event.target.value;
      persist();
      render();
      toast(`回复语气已设为「${AI_TONES.find(tone => tone[0] === aiSettings().tone)[1]}」。`);
      return;
    }
    if (event.target.dataset?.aiSetting === 'business') {
      aiSettings().business = event.target.value.trim().slice(0, AI_BUSINESS_MAX);
      persist();
      render();
      toast('业务说明已保存。');
      return;
    }
    if (event.target.dataset?.aiSetting === 'sendGuard') return aiSetGuard(event.target.checked);
    const id = event.target.dataset?.aiCapability;
    const capability = AI_CAPABILITIES.find(item => item.id === id);
    if (!capability) return;
    const on = event.target.checked;
    aiSettings().enabled[id] = on;
    persist();
    render();
    toast(`${capability.name}已${on ? '启用' : '停用'}。`);
  });

  // ---- voice notes into text (auto-transcribe latest incoming voice notes after 600ms dwell + manual click) ----
  const AI_VOICE_AUTO_LIMIT = 5;
  const AI_VOICE_DWELL_MS = 600;
  const aiTranscribing = new Set();
  const aiVoiceFailed = new Set();
  const aiVoiceQueue = [];
  let aiVoiceBusy = false, aiVoiceTimer = 0, aiVoiceChat = '', aiVoiceDwelt = '';
  // Under a voice note or sound file: its words once they are known, otherwise inline busy/failed/retry status.
  function aiTranscriptHTML(c, m) {
    if (m.transcript) return `<div class="message-translation ai-transcript"><span class="translation-label">${icon('FileText')}转写</span><div>${esc(m.transcript)}</div></div>`;
    if (!c.waChat || !aiCapEnabled('voice.transcribe') || !aiRuntime.provider || !aiRuntime.status?.voice?.configured) return '';
    const busy = aiTranscribing.has(m.id), failed = aiVoiceFailed.has(m.id);
    return `<button type="button" class="fid-link ai-transcribe${failed ? ' is-failed' : ''}" data-ai-transcribe="${esc(m.id)}" ${busy ? 'disabled' : ''}>${icon('FileText')}${busy ? '语音转写中…' : failed ? '未转出 · 点击重试' : '转文字'}</button>`;
  }
  // Draws the open conversation again when it is this customer's.
  function aiRedraw(c) {
    const box = $('#messages');
    if (ui.view !== 'inbox' || !box || box.dataset.customer !== c.id) return;
    const atBottom = box.scrollHeight - box.clientHeight - box.scrollTop <= 40, fromEnd = box.scrollHeight - box.scrollTop;
    openwaKeepPlaying(() => {
      box.innerHTML = messagesHTML(c);
    });
    paintIcons(box);
    const mismatch = $('#ai-lang-mismatch');
    if (mismatch) { mismatch.innerHTML = aiLanguageMismatchHTML(c); paintIcons(mismatch); }
    // At its end the conversation stays at its end: scrolled there now and noted as the page's own move (plan 071),
    // so that a picture that takes its height a moment later keeps it there instead of reading as someone scrolling
    // away. Further up, what is being read stays where it is while translations come in above it.
    if (atBottom) openwaShowEnd();
    else box.scrollTop = box.scrollHeight - fromEnd;
  }
  // Turns one voice note into text and keeps the text on the message. Incoming voice transcripts are translated
  // into the reading language right away.
  function aiTranscribeMessage(c, message, { silent = false } = {}) {
    if (aiHalted()) { aiStopQueues(); return Promise.resolve(false); }
    if (!c || !message || !message.wa || !c.waChat || message.revoked || aiTranscribing.has(message.id)) return Promise.resolve(false);
    aiTranscribing.add(message.id);
    aiRedraw(c);
    return aiRun('voice.transcribe', { account: c.account, chat: c.waChat, id: message.wa }, { customerId: c.id }).then(result => {
      aiTranscribing.delete(message.id);
      if (aiHalted()) { aiStopQueues(); return false; }
      if (result.ok && !message.revoked) {
        aiVoiceFailed.delete(message.id);
        message.transcript = result.text;
        persist();
      } else {
        aiVoiceFailed.add(message.id);
        if (!silent && !result.skipped) toast('这条语音未能转成文字，请稍后再试。');
      }
      aiRedraw(c);
      if (!result.ok || message.revoked || message.side !== 'in') return result.ok;
      if (aiGuardNeutral(result.text) || aiAsked.has(message.id)) return true;
      const readLang = aiSettings().readLanguage;
      aiAsked.add(message.id);
      aiRedraw(c);
      return aiRun('translate.inbound', { text: result.text, to: aiSettings().readLanguage }, { customerId: c.id }).then(translated => {
        aiAsked.delete(message.id);
        if (aiHalted() || message.revoked) return true;
        if (translated.ok) {
          aiTranslateFailed.delete(message.id);
          message.translatedTo = readLang;
          if (translated.text.trim() !== result.text.trim()) message.translated = translated.text;
          persist();
        } else if (!translated.skipped) {
          aiTranslateFailed.add(message.id);
        }
        aiRedraw(c);
        return true;
      });
    });
  }
  function aiTranscribe(messageId) {
    const c = selectedCustomer(), message = c && (data.messages[c.id] || []).find(m => m.id === messageId);
    if (!message) return;
    aiVoiceFailed.delete(messageId);
    aiTranscribeMessage(c, message, { silent: false });
  }
  function aiVoicePump() {
    if (aiHalted()) return aiStopQueues();
    if (aiVoiceBusy || !aiVoiceQueue.length) return;
    const [c, message] = aiVoiceQueue.shift();
    if (!message || message.transcript || message.revoked || aiTranscribing.has(message.id) || aiVoiceFailed.has(message.id)) return aiVoicePump();
    aiVoiceBusy = true;
    aiTranscribeMessage(c, message, { silent: true }).finally(() => {
      aiVoiceBusy = false;
      if (!aiHalted()) aiVoicePump();
    });
  }
  function aiEnqueueVoice(c) {
    if (aiHalted() || !c?.waChat || !aiCapEnabled('voice.transcribe') || !aiRuntime.provider || !aiRuntime.status?.voice?.configured) return;
    const queued = new Set(aiVoiceQueue.map(([, m]) => m.id));
    // Auto-transcribe incoming customer voice notes only; outgoing voice keeps manual click.
    const list = (data.messages[c.id] || []).filter(m => (m.type === 'voice' || m.type === 'audio') && m.side === 'in' && m.wa && !m.transcript && !m.revoked && !aiTranscribing.has(m.id) && !aiVoiceFailed.has(m.id) && !queued.has(m.id));
    for (const m of list.slice(-AI_VOICE_AUTO_LIMIT).reverse()) aiVoiceQueue.push([c, m]);
    aiVoicePump();
  }
  function aiResetVoiceDwell() {
    clearTimeout(aiVoiceTimer);
    aiVoiceTimer = 0;
    aiVoiceChat = '';
    aiVoiceDwelt = '';
  }
  function aiAutoTranscribeConversation(c) {
    if (aiHalted()) { aiResetVoiceDwell(); return aiStopQueues(); }
    if (!c?.waChat || !aiCapEnabled('voice.transcribe') || !aiRuntime.provider || !aiRuntime.status?.voice?.configured) return;
    if (c.id !== aiVoiceChat) {
      for (let i = aiVoiceQueue.length - 1; i >= 0; i--) if (aiVoiceQueue[i][0].id !== c.id) aiVoiceQueue.splice(i, 1);
      clearTimeout(aiVoiceTimer);
      aiVoiceChat = c.id;
      aiVoiceDwelt = '';
      aiVoiceTimer = setTimeout(() => {
        aiVoiceTimer = 0;
        if (aiHalted() || ui.view !== 'inbox' || $('#messages')?.dataset.customer !== c.id) {
          if (aiVoiceChat === c.id) aiVoiceChat = '';
          return;
        }
        aiVoiceDwelt = c.id;
        aiEnqueueVoice(c);
      }, AI_VOICE_DWELL_MS);
    } else if (aiVoiceDwelt === c.id) {
      aiEnqueueVoice(c);
    }
  }
  // Auto-grows the message textarea between 36px and 140px as multi-line quotes or quick replies are typed/inserted.
  function aiResizeComposer(box = $('#composer-text')) {
    if (!box) return;
    box.style.height = 'auto';
    const next = Math.min(140, Math.max(36, box.scrollHeight));
    box.style.height = next + 'px';
    box.style.overflowY = box.scrollHeight > 140 ? 'auto' : 'hidden';
  }

  // ---- quick replies: CRUD, opt-in starter templates, and inline "/" trigger ----
  const AI_STARTER_QUICK = [
    { title: '初次问候', scope: '开场', zh: '您好！感谢联系我们，请问您对哪款产品感兴趣，大约需要多少数量？' },
    { title: '确认规格与数量', scope: '询盘', zh: '好的，请问您需要的具体型号、规格以及预计采购数量是多少？我马上为您核算报价。' },
    { title: '确认收货地址算运费', scope: '报价', zh: '方便提供您的收货国家、城市和邮编吗？我一起帮您核算产品报价和最快运费。' },
    { title: '报价后礼貌跟进', scope: '跟进', zh: '您好，请问之前发给您的报价和产品详情您看过了吗？如有任何疑问或需要调整方案，随时告诉我。' },
    { title: '发货与单号说明', scope: '履约', zh: '您的订单已经安排处理，发货后我会第一时间把物流单号和照片发给您，请放心。' },
    { title: '售后安抚处理', scope: '售后', zh: '非常抱歉给您带来不便！请把具体情况和照片发给我，我立刻为您核实并尽快给出妥善解决方案。' },
  ];
  // Personal quick replies come first (priority on same title); team shared quick replies follow with a read-only badge.
  const aiSharedQuick = () => (Array.isArray(window.WA_SITE?.shared?.quickReplies) ? window.WA_SITE.shared.quickReplies : [])
    .filter(q => q && typeof q === 'object' && q.id && q.zh)
    .map(q => ({ ...q, shared: true }));
  const aiVisibleQuick = () => {
    const personal = Array.isArray(data.quickReplies) ? data.quickReplies : [];
    return [...personal, ...aiSharedQuick()];
  };
  let aiSlashActive = 0, aiSlashDismissed = false;
  function aiSlashClose() {
    $('#ai-slash-menu')?.remove();
    aiSlashActive = 0;
  }
  function aiSlashUpdate() {
    const box = $('#composer-text'), composer = box?.closest('.composer');
    if (!box || !composer || ui.view !== 'inbox') return aiSlashClose();
    const val = box.value;
    if (!val.startsWith('/') || val.includes('\n')) {
      aiSlashDismissed = false;
      return aiSlashClose();
    }
    if (aiSlashDismissed) return aiSlashClose();
    const before = window.WA_SITE?.shared?.version ?? -1;
    window.WA_SITE?.refreshShared?.(false)?.then(() => {
      if ((window.WA_SITE?.shared?.version ?? -1) !== before && $('#ai-slash-menu')) aiSlashUpdate();
    });
    const q = val.slice(1).trim().toLowerCase();
    const list = aiVisibleQuick().filter(item => !q || `${item.title} ${item.scope || ''} ${item.zh || ''}`.toLowerCase().includes(q)).slice(0, 8);
    aiSlashActive = Math.min(aiSlashActive, Math.max(0, list.length - 1));
    let menu = $('#ai-slash-menu');
    if (!menu) {
      menu = document.createElement('div');
      menu.id = 'ai-slash-menu';
      menu.className = 'ai-slash-menu';
      menu.setAttribute('role', 'listbox');
      menu.setAttribute('aria-label', '快捷回复列表');
      composer.append(menu);
    }
    if (list.length) {
      menu.innerHTML = `<div class="ai-slash-head"><span>快捷回复（↑↓ 选择，Enter 插入，Esc 关闭）</span><button type="button" class="link" data-action="quickAll">管理</button></div>`
        + list.map((item, idx) => `<button type="button" class="ai-slash-item${idx === aiSlashActive ? ' active' : ''}" role="option" aria-selected="${idx === aiSlashActive}" data-ai-slash-pick="${esc(item.id)}"><strong>${esc(item.title)}${item.shared ? '<span class="fid-shared-badge">团队</span>' : ''}${item.scope ? `<small>${esc(item.scope)}</small>` : ''}</strong><span>${esc(item.zh)}</span></button>`).join('');
    } else {
      const hasAny = aiVisibleQuick().length > 0;
      menu.innerHTML = `<div class="ai-slash-empty">${hasAny ? `没有匹配「${esc(q)}」的快捷回复` : '还没有快捷回复模板'}<div class="ai-slash-empty-actions">${fidButton('新增快捷回复', 'aiQuickAdd', 'Plus', 'slim blue')}${hasAny ? '' : fidButton('导入常用外贸模板', 'aiQuickImportStarter', 'Sparkles', 'slim')}</div></div>`;
      paintIcons(menu);
    }
  }
  function aiQuickCardHTML(item) {
    const ops = item.shared
      ? `<button type="button" class="fid-btn slim" data-action="aiQuickCopy" data-id="${esc(item.id)}" title="复制为个人话术以便微调">${icon('Copy')}复制为个人</button>`
      : `${fidIcon('编辑快捷回复', 'aiQuickEdit', 'SquarePen', item.id)}${fidIcon('删除快捷回复', 'aiQuickDelete', 'Trash2', item.id, 'fid-danger')}`;
    return `<div class="quick-card-row"><button type="button" class="quick-card" data-action="quick" data-id="${esc(item.id)}"><strong>${esc(item.title)}${item.shared ? '<span class="fid-shared-badge">团队</span>' : ''}<small>${esc(item.scope || '常用')}</small></strong><p>${esc(item.zh)}</p></button><div class="quick-card-ops">${ops}</div></div>`;
  }
  function aiQuickDialog(query = '') {
    const q = query.trim().toLowerCase();
    const all = aiVisibleQuick();
    const list = all.filter(item => !q || `${item.title} ${item.scope || ''} ${item.zh || ''}`.toLowerCase().includes(q));
    const cards = list.map(aiQuickCardHTML).join('');
    const emptyBox = `<div class="quick-empty"><p>${all.length ? '没有匹配的快捷回复。' : '还没有快捷回复。点击下方新增，或一键导入 6 条常用外贸模板（之后可自由修改）。'}</p>${all.length ? '' : fidButton('一键导入 6 条常用外贸模板', 'aiQuickImportStarter', 'Sparkles', 'blue')}</div>`;
    fidDialog('快捷回复', `<div class="modal-body quick-modal">
      <div class="quick-toolbar">
        <input type="search" class="fid-input" id="ai-quick-search" placeholder="搜索标题、分类或话术…" value="${esc(query)}">
        ${fidButton('新增', 'aiQuickAdd', 'Plus', 'blue')}
        ${(data.quickReplies || []).length ? '' : fidButton('导入常用模板', 'aiQuickImportStarter', 'Sparkles')}
      </div>
      <p class="fid-field-help">点击任意一条即可填入消息框并自动译为客户语言；团队公共话术可直接使用或一键复制为个人话术微调。</p>
      <div class="quick-list" id="ai-quick-list">${cards || emptyBox}</div>
    </div>`, fidButton('关 闭', 'close'), true);
    $('#ai-quick-search')?.focus();
  }
  function aiQuickEdit(id = '') {
    const item = (data.quickReplies || []).find(q => q.id === id);
    fidForm(item ? '编辑快捷回复' : '新增快捷回复', 'ai-quick', `<input type="hidden" name="id" value="${esc(item?.id || '')}">
      ${fidFormRow('标题', `<input class="fid-input" style="width:100%" name="title" required maxlength="30" placeholder="例如：确认规格与数量" value="${esc(item?.title || '')}">`, '', true)}
      ${fidFormRow('分类', `<input class="fid-input" style="width:100%" name="scope" maxlength="16" placeholder="例如：开场 / 报价 / 跟进 / 售后" value="${esc(item?.scope || '常用')}">`)}
      ${fidFormRow('话术内容', `<textarea class="fid-input" style="width:100%" name="zh" rows="4" required maxlength="600" placeholder="输入中文或原文话术，插入时会自动按客户语言翻译">${esc(item?.zh || '')}</textarea>`, '', true)}`, '保 存');
  }
  fidForms['ai-quick-form'] = (f, v) => {
    const id = v('id'), title = v('title'), scope = v('scope') || '常用', zh = v('zh');
    if (!title || !zh) return error('请填写标题和话术内容。');
    data.quickReplies ||= [];
    const existing = id ? data.quickReplies.find(q => q.id === id) : null;
    if (existing) Object.assign(existing, { title: title.slice(0, 30), scope: scope.slice(0, 16), zh: zh.slice(0, 600) });
    else data.quickReplies.unshift({ id: nextId('qr'), title: title.slice(0, 30), scope: scope.slice(0, 16), zh: zh.slice(0, 600), owner: ui.persona });
    persist();
    close();
    aiQuickDialog();
    toast(existing ? '快捷回复已更新。' : '快捷回复已添加。');
  };
  Object.assign(fidActions, {
    quickAll: () => {
      aiSlashClose();
      aiQuickDialog();
      const before = window.WA_SITE?.shared?.version ?? -1;
      window.WA_SITE?.refreshShared?.(true)?.then(() => {
        if ((window.WA_SITE?.shared?.version ?? -1) === before) return;
        if (!$('#dialog')?.open || !$('#ai-quick-list')) return;
        aiQuickDialog($('#ai-quick-search')?.value || '');
      });
    },
    aiQuickAdd: () => { aiSlashClose(); aiQuickEdit(''); },
    aiQuickEdit: id => aiQuickEdit(id),
    aiQuickCopy: id => {
      const src = aiSharedQuick().find(q => q.id === id);
      if (!src) return;
      data.quickReplies ||= [];
      const copy = { id: nextId('qr'), title: String(src.title || '').slice(0, 30), scope: String(src.scope || '常用').slice(0, 16), zh: String(src.zh || '').slice(0, 600), owner: ui.persona };
      data.quickReplies.unshift(copy);
      persist();
      aiQuickEdit(copy.id);
      toast('已复制为个人话术，可自由修改口吻。');
    },
    aiQuickDelete: id => {
      data.quickReplies = (data.quickReplies || []).filter(q => q.id !== id);
      persist();
      aiQuickDialog($('#ai-quick-search')?.value || '');
      toast('已删除快捷回复。');
    },
    aiQuickImportStarter: () => {
      data.quickReplies ||= [];
      const titles = new Set(data.quickReplies.map(q => q.title));
      let added = 0;
      for (const tpl of AI_STARTER_QUICK) {
        if (titles.has(tpl.title)) continue;
        data.quickReplies.push({ id: nextId('qr'), ...tpl, owner: ui.persona });
        added += 1;
      }
      persist();
      aiSlashClose();
      if ($('#dialog')?.open) aiQuickDialog($('#ai-quick-search')?.value || '');
      else aiSlashUpdate();
      toast(added ? `已导入 ${added} 条常用外贸模板，输入 / 即可快速使用。` : '常用模板已在列表中。');
    },
  });

  document.addEventListener('input', event => {
    if (event.target.id === 'composer-text') { aiResizeComposer(event.target); aiSlashUpdate(); }
    if (event.target.id === 'ai-quick-search') {
      const q = event.target.value.trim().toLowerCase();
      const list = aiVisibleQuick().filter(item => !q || `${item.title} ${item.scope || ''} ${item.zh || ''}`.toLowerCase().includes(q));
      const host = $('#ai-quick-list');
      if (host) {
        host.innerHTML = list.map(aiQuickCardHTML).join('') || '<div class="quick-empty"><p>没有匹配的快捷回复。</p></div>';
        paintIcons(host);
      }
    }
  });
  document.addEventListener('keydown', event => {
    const menu = $('#ai-slash-menu');
    if (!menu || event.target.id !== 'composer-text') return;
    const items = [...menu.querySelectorAll('[data-ai-slash-pick]')];
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      aiSlashDismissed = true;
      return aiSlashClose();
    }
    if (!items.length) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      aiSlashActive = (aiSlashActive + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
      items.forEach((el, idx) => { el.classList.toggle('active', idx === aiSlashActive); el.setAttribute('aria-selected', String(idx === aiSlashActive)); });
      items[aiSlashActive]?.scrollIntoView({ block: 'nearest' });
    } else if (!event.ctrlKey && !event.altKey && !event.metaKey && ((event.key === 'Enter' && !event.shiftKey && !event.isComposing) || event.key === 'Tab')) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      const id = items[aiSlashActive]?.dataset.aiSlashPick;
      aiSlashClose();
      if (id) fillQuick(id);
    }
  }, true);

  document.addEventListener('input', event => {
    if (event.target.id === 'ai-ghost-edit-text') {
      const wrap = event.target.closest?.('[data-ai-ghost]');
      const c = customer(wrap?.dataset.aiGhost), batch = c && aiCandidates.get(c.id), opt = batch?.options?.[batch.selected];
      if (opt) {
        opt.text = event.target.value;
        if (opt.text !== opt.aiText) opt.zhStale = true;
        if (opt.text.trim() !== opt.requestText) { opt.requestId = ''; opt.requestText = ''; }
      }
      event.target.style.height = 'auto';
      event.target.style.height = Math.min(220, Math.max(66, event.target.scrollHeight + 4)) + 'px';
      return;
    }
    if (event.target.id === 'ai-ghost-edit-how') {
      const wrap = event.target.closest?.('[data-ai-ghost]');
      const c = customer(wrap?.dataset.aiGhost), batch = c && aiCandidates.get(c.id), opt = batch?.options?.[batch.selected];
      if (opt) opt.editHow = event.target.value;
    }
  });
  document.addEventListener('keydown', event => {
    if (event.target.id === 'ai-ghost-edit-how') {
      const wrap = event.target.closest?.('[data-ai-ghost]');
      const c = customer(wrap?.dataset.aiGhost);
      if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        event.stopPropagation();
        if (c) aiGhostAiEdit(c);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (c) aiGhostEditDone(c);
      }
      return;
    }
    if (event.target.id === 'ai-ghost-edit-text' && event.key === 'Escape') {
      const wrap = event.target.closest?.('[data-ai-ghost]');
      const c = customer(wrap?.dataset.aiGhost);
      event.preventDefault();
      event.stopPropagation();
      if (c) aiGhostEditDone(c);
      return;
    }
    const card = event.target.closest?.('.ai-ghost-card[data-ai-ghost-opt]');
    if (card && event.target === card && (event.key === 'Enter' || event.key === ' ')) {
      const wrap = card.closest('[data-ai-ghost]');
      const c = customer(wrap?.dataset.aiGhost);
      event.preventDefault();
      if (c) aiGhostSelect(c, Number(card.dataset.aiGhostOpt));
    }
  }, true);

  document.addEventListener('click', event => {
    if (event.target.closest?.('[data-ai-guard]')) aiSetGuard(!aiGuardOn());
    if (event.target.closest?.('[data-ai-shortcut]')) aiShortcutOpen();
    if (event.target.closest?.('[data-ai-rewrite]')) aiRewriteOpen();
    const ghostAct = event.target.closest?.('[data-ai-ghost-act]');
    if (ghostAct) {
      const wrap = ghostAct.closest('[data-ai-ghost]');
      const c = customer(wrap?.dataset.aiGhost);
      if (c) {
        const act = ghostAct.dataset.aiGhostAct;
        if (act === 'cancel') aiClearCandidates(c.id, true);
        else if (act === 'retry') aiGhostRegenerate(c);
        else if (act === 'edit') aiGhostEditStart(c);
        else if (act === 'edit-done') aiGhostEditDone(c);
        else if (act === 'ai-edit') aiGhostAiEdit(c);
        else if (act === 'send') aiGhostSend(c);
      }
      return;
    }
    const ghostOpt = event.target.closest?.('.ai-ghost-card[data-ai-ghost-opt]');
    if (ghostOpt && !event.target.closest?.('.ai-ghost-editor')) {
      const wrap = ghostOpt.closest('[data-ai-ghost]');
      const c = customer(wrap?.dataset.aiGhost);
      if (c) aiGhostSelect(c, Number(ghostOpt.dataset.aiGhostOpt));
      return;
    }
    const langQuick = event.target.closest?.('[data-ai-lang-quick]');
    if (langQuick) {
      const c = customer(langQuick.dataset.customer);
      if (c) aiSetLanguage(c, langQuick.dataset.aiLangQuick);
    }
    const chip = event.target.closest?.('[data-ai-rewrite-chip]');
    if (chip) {
      const input = $('#ai-rewrite-instruction');
      if (input) {
        input.value = chip.dataset.aiRewriteChip;
        input.focus();
      }
    }
    const pick = event.target.closest?.('[data-ai-slash-pick]');
    if (pick) {
      aiSlashClose();
      fillQuick(pick.dataset.aiSlashPick);
    } else if ($('#ai-slash-menu') && !event.target.closest?.('#ai-slash-menu, #composer-text')) {
      aiSlashClose();
    }
    if (event.target.closest?.('[data-ai-shortcut-default]')) aiShortcutShow(AI_SHORTCUT_DEFAULT);
    if (event.target.id === 'ai-shortcut-key') aiShortcutRecord(true);
    const ask = event.target.closest?.('[data-ai-transcribe]');
    if (ask) aiTranscribe(ask.dataset.aiTranscribe);
    const retryTrans = event.target.closest?.('[data-ai-retranslate]');
    if (retryTrans) aiRetryTranslate(retryTrans.dataset.aiRetranslate);
  });

  // Every time the page is drawn with a conversation on screen, untranslated messages and latest voice notes are queued.
  const aiDraw = render;
  render = function() {
    if (window.WA_SITE?.user?.role === 'agent') {
      if (Array.isArray(ui.tabs) && ui.tabs.includes('ai')) ui.tabs = ui.tabs.filter(tab => tab !== 'ai');
      if (ui.view === 'ai') ui.view = 'inbox';
    }
    aiDraw();
    if (ui.view === 'inbox') {
      aiResizeComposer();
      const ghostTa = $('#ai-ghost-edit-text');
      if (ghostTa) ghostTa.style.height = Math.min(220, Math.max(66, ghostTa.scrollHeight + 4)) + 'px';
      const activeC = selectedCustomer(), sendBtn = document.querySelector('[data-action="send"]');
      if (sendBtn) sendBtn.classList.toggle('is-translating', Boolean(activeC && aiDraftPending.has(activeC.id)));
    } else aiResetVoiceDwell();
    if (aiHalted()) { aiResetVoiceDwell(); return aiStopQueues(); }
    const box = $('#messages'), c = ui.view === 'inbox' && box ? customer(box.dataset.customer) : null;
    if (!c) aiResetVoiceDwell();
    if (c) aiTranslateConversation(c);
    if (c) aiAutoTranscribeConversation(c);
  };

  aiDetectRelay();
