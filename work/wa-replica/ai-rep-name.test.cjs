const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const relay = require('./ai-relay.cjs');

const aiSrc = fs.readFileSync(path.join(__dirname, 'fidelity-ai.js'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(__dirname, 'fidelity-index.html'), 'utf8');

function extractSlice(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker);
  assert(s !== -1, `Missing start marker: ${startMarker}`);
  const e = src.indexOf(endMarker, s);
  assert(e !== -1, `Missing end marker: ${endMarker}`);
  return src.slice(s, e);
}

const repCode = extractSlice(
  aiSrc,
  '  function aiCleanRepName(raw) {',
  '  function aiSyncRepNameUI() {'
);

function makeHarness(initialRepName = '') {
  const settings = { repName: initialRepName };
  const sandbox = {
    AI_REP_NAME_MAX: 40,
    AI_PERSONA_MAX: 4000,
    aiSettings: () => settings,
  };
  vm.runInNewContext(
    `${repCode}\nthis.__exports = { aiCleanRepName, aiRepName, aiSetRepName, aiApplyRepName };`,
    sandbox,
    { filename: 'fidelity-ai-rep-name-slice.js' }
  );
  return { settings, ...sandbox.__exports };
}

test('aiApplyRepName replaces Plan B default English names and locks the configured rep name', () => {
  const h = makeHarness('Irene');
  const planB11 = '我是谁：\n我是 VialCove 的一对一专属资深销售顾问（默认英文名 Marcus，男性，35岁）。\n参考回复示例：\nHi David, great to connect with you.';
  const out = h.aiApplyRepName(planB11);
  assert(out.startsWith('【顾问对外英文名锁定】当前顾问对外使用的英文名为 Irene。'));
  assert(out.includes('对外英文名 Irene，男性，35岁'));
  assert(!out.includes('默认英文名 Marcus'));
  // Customer names inside examples must never be touched.
  assert(out.includes('Hi David, great to connect with you.'));
});

test('aiApplyRepName handles all four Plan B personas and {{REP_NAME}} / {{REP_NAME | Default}} placeholders', () => {
  const h = makeHarness('  Alex\n  Chen  ');
  assert.equal(h.aiRepName(), 'Alex Chen');

  for (const def of ['Marcus', 'Ethan', 'Chloe', 'Evelyn']) {
    const p = `我是 VialCove 的顾问（默认英文名 ${def}，31岁）。`;
    const applied = h.aiApplyRepName(p);
    assert(applied.includes('对外英文名 Alex Chen，31岁'));
    assert(!applied.includes(def));
  }

  const withPlaceholders = 'Name: {{REP_NAME | Marcus}}, signed {{REP_NAME}}';
  const replaced = h.aiApplyRepName(withPlaceholders, 'Sophie');
  assert(replaced.includes('Name: Sophie, signed Sophie'));

  // When repName is empty, falls back to placeholder default and preserves Plan B text unchanged.
  const emptyH = makeHarness('');
  assert.equal(emptyH.aiApplyRepName(withPlaceholders), 'Name: Marcus, signed ');
  const rawPlanB = '我是 VialCove 的顾问（默认英文名 Evelyn，31岁）。';
  assert.equal(emptyH.aiApplyRepName(rawPlanB), rawPlanB);
  assert.equal(emptyH.aiApplyRepName('', 'Irene'), '');
});

test('aiApplyRepName never exceeds AI_PERSONA_MAX even on long Plan B personas', () => {
  const h = makeHarness('Irene');
  const maxPersona = '默认英文名 Marcus\n' + 'a'.repeat(3980);
  const out = h.aiApplyRepName(maxPersona);
  assert(out.length <= 4000);
  assert(out.startsWith('【顾问对外英文名锁定】当前顾问对外使用的英文名为 Irene。'));
});

test('topbar rep-name config replaces static 内部版 pill and ai-relay respects Seller persona precedence', () => {
  assert(htmlSrc.includes('id="ai-rep-name-btn" data-ai-rep-name'));
  assert(!htmlSrc.includes('内部版'));
  assert(!htmlSrc.includes('当前工作台：'));

  const optPrompt = relay.rewriteOptionsPrompt({
    to: 'English',
    persona: '我是谁：Evelyn，冰山美人，禁用 friend，极少用表情',
    previewLanguage: '中文',
    hasDraft: false,
  });
  assert(optPrompt.includes('take STRICT precedence over the general defaults and example below'));
  assert(!optPrompt.includes('amigo/friend'));
});

test('per-WhatsApp-account rep names stay isolated, support explicit clearing, and fall back for legacy sites', () => {
  const h = makeHarness('Jessica');
  // Unconfigured account inherits legacy site-wide repName seamlessly.
  assert.equal(h.aiRepName('a1'), 'Jessica');
  assert.equal(h.aiRepName('a2'), 'Jessica');

  // Setting per-account names isolates each WhatsApp account.
  h.aiSetRepName('a1', 'Chloe');
  h.aiSetRepName('a2', 'Marcus');
  assert.equal(h.aiRepName('a1'), 'Chloe');
  assert.equal(h.aiRepName('a2'), 'Marcus');
  assert.equal(h.aiRepName('a3'), 'Jessica');

  // Explicitly clearing an account's name keeps it blank instead of leaking legacy repName.
  h.aiSetRepName('a2', '   ');
  assert.equal(h.aiRepName('a2'), '');
  assert.equal(h.aiRepName('a1'), 'Chloe');

  const base = '我是 VialCove 的顾问（默认英文名 Evelyn，31岁）。';
  assert(h.aiApplyRepName(base, h.aiRepName('a1')).includes('对外英文名 Chloe，31岁'));
  assert(h.aiApplyRepName(base, h.aiRepName('a2')).includes('默认英文名 Evelyn，31岁'));
});
