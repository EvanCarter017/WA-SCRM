const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const aiSrc = fs.readFileSync(path.join(__dirname, 'fidelity-ai.js'), 'utf8');

function extractSlice(startMarker, endMarker) {
  const s = aiSrc.indexOf(startMarker);
  assert(s !== -1, `Missing start marker: ${startMarker}`);
  const e = aiSrc.indexOf(endMarker, s);
  assert(e !== -1, `Missing end marker: ${endMarker}`);
  return aiSrc.slice(s, e);
}

const helpersCode = extractSlice(
  '  // Whether a text is already written in the reading language',
  '  // Puts messages of a customer in the line.'
);
const guardNeutralCode = extractSlice(
  '  // Text that needs no translation in any language:',
  '  // The same words, whatever the spacing'
);

function makeHarness(messagesByCustomer = {}, outTransBackfill = undefined) {
  let persisted = 0;
  const data = {
    messages: Object.fromEntries(Object.entries(messagesByCustomer).map(([k, v]) => [k, v.map(m => ({ ...m }))])),
    ...(outTransBackfill !== undefined ? { outTransBackfill } : {}),
  };
  const sandbox = {
    data,
    aiAsked: new Set(),
    openwaMediaText: { image: '[图片]', video: '[视频]', audio: '[语音]', voice: '[语音]', document: '[文件]' },
    persist: () => { persisted += 1; },
  };
  vm.runInNewContext(
    `${guardNeutralCode}\n${helpersCode}\nthis.__exports = { aiLikelyInReadLanguage, aiBackfillSkippedOutboundTranslations, aiTranslatable, aiWantsTranslation, aiGuardNeutral };`,
    sandbox,
    { filename: 'fidelity-ai-outbound-trans-slice.js' }
  );
  return { data, persisted: () => persisted, ...sandbox.__exports };
}

test('aiLikelyInReadLanguage distinguishes raw foreign text from reading-language text', () => {
  const h = makeHarness();
  assert.equal(h.aiLikelyInReadLanguage("Hi! I'd be happy to help you get Order #hang-141206101 completed 😊", '中文'), false);
  assert.equal(h.aiLikelyInReadLanguage('Hola, tu pedido ya salió hoy.', '中文'), false);
  assert.equal(h.aiLikelyInReadLanguage('好的，您的订单 Tirzepatide 40mg 已经发出啦', '中文'), true);
  assert.equal(h.aiLikelyInReadLanguage('收到，马上处理', '中文'), true);
  assert.equal(h.aiLikelyInReadLanguage('https://www.dalhoben.com/?pc_manual=abc', '中文'), true);
  assert.equal(h.aiLikelyInReadLanguage('ありがとうございます', '日本語'), true);
  assert.equal(h.aiLikelyInReadLanguage('Hello friend', '日本語'), false);
  assert.equal(h.aiLikelyInReadLanguage('Hola amigo', 'English'), false);
});

test('aiBackfillSkippedOutboundTranslations clears wrongly skipped English outbound messages once and stays idempotent', () => {
  const h = makeHarness({
    c1: [
      {
        id: 'mmx7l2z17y692',
        side: 'out',
        text: "Hi! I'd be happy to help you get Order #hang-141206101 completed 😊 This happens sometimes when a card or bank flags a larger single transaction.",
        translated: '',
        translatedTo: '中文',
      },
      {
        id: 'mmx7latw0tgyg',
        side: 'out',
        text: 'https://www.dalhoben.com/?pc_manual=e1k9iz9ltgeh97iv',
        translated: '',
        translatedTo: '中文',
      },
      {
        id: 'mmx7leo2hicx5',
        side: 'out',
        text: 'Take a look and let me know if anything needs to be changed.',
        translated: '请看一下，如有需要修改的地方请告诉我。',
        translatedTo: '中文',
      },
      {
        id: 'm_zh_raw',
        side: 'out',
        text: '好的，您的订单我马上安排',
        translated: '',
        translatedTo: '中文',
      },
    ],
  });

  const changed = h.aiBackfillSkippedOutboundTranslations();
  assert.equal(changed, true);
  assert.equal(h.data.outTransBackfill, 1);
  assert.equal(h.persisted(), 1);

  const [enRaw, urlOnly, alreadyTranslated, zhRaw] = h.data.messages.c1;
  assert.equal(enRaw.translatedTo, undefined);
  assert.equal(h.aiWantsTranslation(enRaw, '中文'), true);
  assert.equal(urlOnly.translatedTo, '中文');
  assert.equal(h.aiWantsTranslation(urlOnly, '中文'), false);
  assert.equal(alreadyTranslated.translatedTo, '中文');
  assert.equal(h.aiWantsTranslation(alreadyTranslated, '中文'), false);
  assert.equal(zhRaw.translatedTo, '中文');
  assert.equal(h.aiWantsTranslation(zhRaw, '中文'), false);

  // If AI later marks a brand-only message translatedTo='中文' with no translated diff, backfill will never loop
  h.data.messages.c1.push({ id: 'm_brand', side: 'out', text: 'VialCove', translatedTo: '中文' });
  assert.equal(h.aiBackfillSkippedOutboundTranslations(), false);
  assert.equal(h.data.messages.c1.at(-1).translatedTo, '中文');
});
