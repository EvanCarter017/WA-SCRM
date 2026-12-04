const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const relay = require('./ai-relay.cjs');

const aiSrc = fs.readFileSync(path.join(__dirname, 'fidelity-ai.js'), 'utf8');

function extractSlice(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker);
  assert(s !== -1, `Missing start marker: ${startMarker}`);
  const e = src.indexOf(endMarker, s);
  assert(e !== -1, `Missing end marker: ${endMarker}`);
  return src.slice(s, e);
}

const ctxCode = extractSlice(
  aiSrc,
  '  function aiRewriteContext(c) {',
  '  function aiClearCandidates(customerId, redraw = true) {'
);

function makeContextHarness(messagesByCustomer, tagsById = {}) {
  const sandbox = {
    conversationMessages: c => messagesByCustomer[c.id] || [],
    aiVoiceText: m => m.transcript || '',
    openwaCaption: (_c, m) => String(m.text || ''),
    openwaMediaText: { image: '[图片]', video: '[视频]', audio: '[语音]', document: '[文件]' },
    fidPhoneDigits: p => String(p || '').replace(/\D/g, ''),
    tag: id => tagsById[id] || null,
  };
  vm.runInNewContext(
    `${ctxCode}\nthis.__exports = { aiRewriteContext, aiCustomerDossierContext };`,
    sandbox,
    { filename: 'fidelity-ai-command-context.js' }
  );
  return sandbox.__exports;
}

test('aiRewriteContext preserves media indicators alongside chat text and skips revoked/system entries', () => {
  const h = makeContextHarness({
    c1: [
      { side: 'in', type: 'image', text: '[图片]' },
      { side: 'in', type: 'text', text: 'How much for RT30?' },
      { side: 'out', type: 'text', text: 'deleted', revoked: true },
      { side: 'out', type: 'document', text: 'COA.pdf' },
    ],
  });
  const ctx = JSON.parse(JSON.stringify(h.aiRewriteContext({ id: 'c1' })));
  assert.deepEqual(ctx, [
    { from: 'customer', text: '[图片]' },
    { from: 'customer', text: 'How much for RT30?' },
    { from: 'me', text: '[文件] COA.pdf' },
  ]);
});

test('aiCustomerDossierContext summarizes CRM profile, orders, cold-start status, and notes within 600 chars', () => {
  const h = makeContextHarness(
    {
      c1: [
        { side: 'in', type: 'text', text: 'Hi, checking price', at: Date.now() - 5 * 3600000 },
        { side: 'out', type: 'text', text: 'Sure!', at: Date.now() - 4 * 3600000 },
      ],
      cCold: [
        { side: 'out', type: 'text', text: 'First ping', at: Date.now() - 3600000 },
      ],
    },
    { t1: { name: '高意向' }, t2: { name: '询问运费' } }
  );

  const warm = h.aiCustomerDossierContext({
    id: 'c1',
    name: 'Gianna',
    phone: '+17876744579',
    customerStatus: 'abandoned',
    tier: 'A',
    source: '独立站',
    tags: ['t1', 't2'],
    orders: [{ no: 'ORD-88', status: 'shipped' }],
    notes: '对纯度很看重',
  });
  assert(warm.includes('客户姓名：Gianna'));
  assert(warm.includes('状态：弃单'));
  assert(warm.includes('意向等级：A'));
  assert(warm.includes('标签：高意向、询问运费'));
  assert(warm.includes('订单：ORD-88(已发货)'));
  assert(warm.includes('私密备注：对纯度很看重'));
  assert(warm.length <= 600);

  const cold = h.aiCustomerDossierContext({
    id: 'cCold',
    name: '+1 (939) 419-1073',
    phone: '+1 (939) 419-1073',
    notes: 'x'.repeat(800),
  });
  assert(cold.includes('客户姓名：未知（勿把手机号当姓名称呼）'));
  assert(cold.includes('冷启动状态：客户尚未回复过任何消息'));
  assert(cold.length <= 600);
});

test('rewriteOptionsPrompt in instruction-driven mode forbids literal translation of internal commands', () => {
  const prompt = relay.rewriteOptionsPrompt({
    to: 'English',
    persona: '我是谁：Marcus',
    previewLanguage: '中文',
    hasDraft: false,
  });
  assert(prompt.includes('instruction-driven AI sales copilot'));
  assert(prompt.includes('NEVER translate or paraphrase the instruction literally to the customer'));
  assert(prompt.includes('0 customer messages = cold outreach'));
  assert(aiSrc.includes('function aiRewriteTrigger()'));
  assert(aiSrc.includes('data-ai-ghost-persona'));
});

test('aiRewriteTrigger executes short composer text directly as an AI command and clears composer', () => {
  const triggerCode = extractSlice(
    aiSrc,
    '  function aiClearComposerCommand(c) {',
    '  function aiRewriteOpen(presetInstruction = \'\') {'
  );
  const calls = { generated: [], opened: [], persisted: 0, refreshed: 0, synced: 0, updatedSend: 0 };
  const box = { value: '我要跟进这个客户' };
  const draftObj = { text: '我要跟进这个客户', translated: 'old', source: 'old' };
  const cust = { id: 'c1', name: 'Gianna' };
  const personaObj = { id: 'p3', name: '温柔海归甜心', text: 'persona body' };
  const sandbox = {
    AI_INSTRUCTION_MAX: 300,
    aiRuntime: { provider: 'server' },
    aiCandidates: new Map(),
    aiDraftPending: new Map([['c1', { rewrite: false }]]),
    selectedCustomer: () => cust,
    aiCustomerLanguage: () => '英语',
    aiChatPersona: () => personaObj,
    draft: () => draftObj,
    $: sel => (sel === '#composer-text' ? box : null),
    aiResizeComposer: () => {},
    aiRefreshDraftPreview: () => { calls.refreshed += 1; },
    aiSyncTranslateBtn: () => { calls.synced += 1; },
    updateSendState: () => { calls.updatedSend += 1; },
    persist: () => { calls.persisted += 1; },
    toast: () => {},
    aiGenerateCandidates: (c, args) => { calls.generated.push({ id: c.id, ...args }); },
    aiRewriteOpen: preset => { calls.opened.push(preset); },
  };
  vm.runInNewContext(
    `${triggerCode}\nthis.__exports = { aiClearComposerCommand, aiRewriteTrigger };`,
    sandbox,
    { filename: 'fidelity-ai-trigger.js' }
  );

  // 1) Short command in composer -> clears composer & fires directly without modal.
  sandbox.__exports.aiRewriteTrigger();
  assert.equal(box.value, '');
  assert.equal(draftObj.text, '');
  assert.equal(draftObj.translated, '');
  assert.equal(calls.opened.length, 0);
  assert.equal(calls.generated.length, 1);
  assert.equal(calls.generated[0].text, '');
  assert.equal(calls.generated[0].instruction, '我要跟进这个客户');
  assert.equal(calls.generated[0].persona.id, 'p3');

  // 2) Empty composer -> opens AI command dialog.
  sandbox.__exports.aiRewriteTrigger();
  assert.equal(calls.opened.length, 1);
  assert.equal(calls.generated.length, 1);

  // 3) Very long pasted draft (>300 chars) -> opens dialog without clearing composer.
  box.value = 'A'.repeat(320);
  draftObj.text = box.value;
  sandbox.__exports.aiRewriteTrigger();
  assert.equal(calls.opened.length, 2);
  assert.equal(box.value.length, 320);
});

test('wa-translator alignment: 20-message 600-char timestamped context, timeContext, and [Analysis] parsing', () => {
  const many = Array.from({ length: 24 }, (_, idx) => ({
    side: idx % 2 === 0 ? 'in' : 'out',
    type: 'text',
    at: Date.UTC(2026, 11, 1, 8, idx),
    text: idx === 23 ? 'Z'.repeat(650) : `msg-${idx}`,
  }));
  const sandbox = {
    conversationMessages: () => many,
    aiVoiceText: () => '',
    openwaCaption: (_c, m) => String(m.text || ''),
    openwaMediaText: { image: '[图片]' },
    fidPhoneDigits: p => String(p || '').replace(/\D/g, ''),
    tag: () => null,
    lcLocalDateStr: ms => new Date(ms).toISOString().slice(0, 10),
    lcFormatClock: ms => new Date(ms).toISOString().slice(11, 16),
  };
  vm.runInNewContext(
    `${ctxCode}\nthis.__exports = { aiRewriteContext, aiCurrentTimeContext };`,
    sandbox,
    { filename: 'fidelity-ai-time-context.js' }
  );
  const ctx = JSON.parse(JSON.stringify(sandbox.__exports.aiRewriteContext({ id: 'c1' })));
  assert.equal(ctx.length, 20);
  assert.equal(ctx[0].text, 'msg-4');
  assert.equal(ctx[0].time, '2026-12-01 08:04');
  assert.equal(ctx[19].text.length, 600);
  assert.match(sandbox.__exports.aiCurrentTimeContext(), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} /);

  const tc = relay.rewriteTimeContext('2026-12-04 23:58 Friday (UTC+08:00)');
  assert(tc.includes('=== Time context ==='));
  assert(tc.includes('Right now it is 2026-12-04 23:58 Friday (UTC+08:00)'));
  assert(tc.includes('Never infer their country, region, time zone or current local time'));

  const prompt = relay.rewriteOptionsPrompt({
    to: 'Spanish',
    persona: '我是谁：Chloe',
    previewLanguage: '中文',
    hasDraft: false,
  });
  assert(prompt.includes('[Analysis]'));
  assert(prompt.includes('Do not leave any Chinese (Han) characters in customer-facing text'));
  assert(prompt.includes('point out which line in Option 1 is the strongest and why it works'));

  const sample = [
    '[Analysis]',
    '目前处于重新激活阶段，间隔了几天适合轻松跟进。',
    '[Option 1 | 轻松跟进]',
    'Hola! Solo quería pasar a saludar.',
    '[Preview]',
    '你好！只是想顺便问候一下。',
    '[Option 2 | 引导需求]',
    'Hola, ¿sigues buscando TR60 o TR20?',
    '[Preview]',
    '你好，你还在看 TR60 或 TR20 吗？',
  ].join('\n');
  assert.equal(relay.parseRewriteAnalysis(sample), '目前处于重新激活阶段，间隔了几天适合轻松跟进。');
  assert.equal(relay.parseRewriteOptions(sample).length, 2);
  assert.equal(relay.parseRewriteAnalysis('【分析】\n老客回访\n【回复1｜简短】\nHi\n【中文】\n嗨'), '老客回访');
});
