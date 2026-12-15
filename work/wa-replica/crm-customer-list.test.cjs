'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

// Exercise the actual list closure without starting the browser bootstrap or exporting test hooks.
const script = new vm.Script(readFileSync(join(__dirname, 'fidelity-crm-v2.js'), 'utf8').replace(
  'window.WA_CRM_V2 = {',
  'window.list = { state, renderUnifiedTableHtml, buildUnifiedToolbarHtml, applyLocalFiltersAndSort }; window.WA_CRM_V2 = {'
));

function directory(items, role = 'agent', overrides = {}) {
  const window = { addEventListener() {} };
  const counter = { classList: { toggle() {} } };
  const tierCount = { classList: { toggle() {} } };
  const dock = { querySelectorAll: () => [], querySelector: () => null };
  const document = {
    ...dock, readyState: 'loading', addEventListener() {},
    getElementById: (id) => id === 'crm2-batch-dock' ? dock : null,
    querySelectorAll: (sel) => sel === '[data-crm2-sig-cnt="has_cart"]' ? [counter]
      : sel === '[data-crm2-tier-cnt="all"]' ? [tierCount] : [],
  };
  script.runInNewContext({ window, document, location: { pathname: '/customers' } });
  const { state, renderUnifiedTableHtml, buildUnifiedToolbarHtml, applyLocalFiltersAndSort } = window.list;
  const scope = role === 'agent' ? 'agent' : 'master';
  Object.assign(state, { user: { role }, customersLoaded: true, allCustomers: items, customers: items }, overrides);
  return {
    html: () => renderUnifiedTableHtml(scope),
    toolbar: () => buildUnifiedToolbarHtml(scope),
    counter, tierCount,
    update(changes) {
      Object.assign(state, changes);
      applyLocalFiltersAndSort(true);
      return Array.from(state.customers, (c) => c.id);
    },
  };
}

const customer = {
  id: 'one', name: '测试客户', address: { country: 'US', state: 'FL' }, primaryPhone: '+12025550124',
  primaryEmail: 'one@example.test', coAgents: [{ name: '甲' }, { name: '乙' }], isCrossStore: true,
  legacySite: 'a', legacyCustomerId: 'old-one', tags: ['lead_checkout_blur', 'coupon_offer'],
};
const rowText = (html) => html.match(/<tbody>([\s\S]*?)<\/tbody>/)[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

const desktop = (html) => html.match(/<tbody>([\s\S]*?)<\/tbody>/)[1];
const mobile = (html) => html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/)[1];
const actionOrder = (html) => Array.from(html.matchAll(/data-(?:crm2-(open|wa|email)-cid|master="(openCust)")/g), (m) => m[1] || m[2]);

test('desktop contact text opens the profile through the row, with separate copy buttons and scoped channels', () => {
  const html = directory([customer]).html();
  const row = desktop(html);
  assert.equal(row.match(/data-crm2-table-row=/g).length, 1);
  assert.match(row, /美国 · FL · 跨站/);
  assert.match(row, /共跟 2 人/);
  assert.match(row, /class="crm2-name-link" data-crm2-open-cid="one"/);
  assert.match(row, /data-crm2-select-row="one"/);
  for (const value of [customer.primaryPhone, customer.primaryEmail]) {
    assert.ok(row.includes(`<span class="crm2-list-contact" title="${value}">${value}</span><button type="button" class="crm2-copy-mini" data-crm2-copy="${value}"`));
  }
  assert.equal(row.match(/>复制<\/button>/g).length, 2);
  assert.deepEqual(actionOrder(row.slice(row.indexOf('crm2-list-actions'))), ['wa', 'email', 'open']);
  assert.match(row, /data-crm2-wa-cid="one" aria-label="发送 WhatsApp 消息/);
  assert.match(row, /data-crm2-email-cid="one" aria-label="查看邮件往来/);
  assert.match(row, /data-crm2-open-cid="one" aria-label="查看客户档案/);
  assert.doesNotMatch(html, /data-crm2-pick-|data-master=/);
  assert.doesNotMatch(rowText(html), /lead_checkout|coupon_offer/);

  const masked = directory([{ ...customer, primaryPhone: '***0124', primaryEmail: 'o***@example.test' }], 'agent',
    { piiStatus: { masked: true, crossIsolated: true } });
  assert.doesNotMatch(masked.html() + masked.toolbar(), /data-crm2-copy|跨站|共跟|甲 · 乙|data-crm2-export-csv|one@example/);
  assert.match(masked.html(), /\*\*\*0124/);
  assert.match(masked.html(), /data-crm2-wa-cid=/);
  const scoped = directory([{ ...customer, piiMasked: true, crossIsolated: true }]).html();
  assert.doesNotMatch(scoped, /data-crm2-copy|跨站|共跟|甲 · 乙/);
  const master = desktop(directory([customer], 'supervisor').html());
  assert.deepEqual(actionOrder(master.slice(master.indexOf('crm2-list-actions'))), ['email', 'openCust', 'open']);
  assert.match(master, /data-master="openCust" data-id="a" data-cid="old-one"[^>]+title="巡检客户"/);
  assert.doesNotMatch(master, /data-crm2-wa-cid/);
  assert.doesNotMatch(directory([{ ...customer, legacySite: '' }], 'supervisor').html(), /data-master=/);
});

test('mobile uses the original card actions and a plain name in all three views', () => {
  for (const viewMode of ['standard', 'full', 'behavior']) {
    for (const role of ['agent', 'supervisor']) {
      const html = directory([customer], role, { viewMode }).html();
      assert.equal(html.match(/<article class="crm2-mob-card/g).length, 1);
      const card = mobile(html);
      assert.match(card, /<strong[^>]*>测试客户<\/strong>/);
      assert.doesNotMatch(card, /crm2-name-link|data-crm2-(?:select|copy)|data-master|onclick/);
      assert.deepEqual(actionOrder(card), role === 'agent' ? ['open', 'wa', 'email'] : ['open', 'email']);
      assert.match(card, /data-crm2-open-cid="one">查看档案/);
      assert.match(card, /data-crm2-email-cid="one">发邮件/);
      if (role === 'agent') assert.match(card, /data-crm2-wa-cid="one">发消息/);
    }
  }
  const single = { ...customer, primaryPhone: '', paidCount: 2, totalSpent: '43.10', cartItems: [{ title: '礼物' }] };
  const card = mobile(directory([single]).html());
  assert.deepEqual(actionOrder(card), ['open', 'email']);
  assert.match(card, /复购客户[\s\S]*礼物[\s\S]*\$43\.10/);
  assert.deepEqual(actionOrder(mobile(directory([{ ...single, primaryEmail: '' }]).html())), ['open']);
});

test('rank and real status retain their roles and targets, independent of the summary', () => {
  const c = { ...customer, tier: 'B', paidCount: 2, customerStatus: 'organic' };
  for (const pick of [desktop, mobile]) {
    const agent = pick(directory([c]).html());
    assert.match(agent, /pwa-rank-readonly/);
    assert.match(agent, /is-readonly[^>]+>自然线索/);
    assert.match(agent, /复购客户/);
    assert.doesNotMatch(agent, /data-crm2-pick-/);
    for (const role of ['supervisor', 'admin']) {
      const editable = pick(directory([c], role).html());
      assert.match(editable, /data-crm2-pick-rank="one" data-cur-tier="B"/);
      assert.match(editable, /data-crm2-pick-status="one" data-cur-status="organic"[^>]*>自然线索<\/button>/);
      assert.match(editable, /复购客户/);
      assert.equal(editable.match(/data-crm2-pick-status=/g).length, 1);
      const unmarked = pick(directory([{ ...customer, cartCount: 1 }], role).html());
      assert.match(unmarked, /data-cur-status=""[^>]*>未标记<\/button>/);
      assert.match(unmarked, /加购客户/);
    }
    const paid = pick(directory([{ ...customer, paidCount: 1, customerStatus: 'converted' }], 'supervisor').html());
    assert.match(paid, /data-cur-status="converted"[^>]*>已成交<\/button>/);
    assert.doesNotMatch(paid, /成交客户/);
    const pending = pick(directory([{ ...customer, abandonedAmount: 1, customerStatus: 'abandoned' }], 'supervisor').html());
    assert.match(pending, /data-cur-status="abandoned"[^>]*>弃单<\/button>/);
    assert.doesNotMatch(pending, /弃单客户/);
  }
});

test('paid plus pending keeps both amounts distinct and alerts appear only once', () => {
  const html = directory([{ ...customer, paidCount: 2, totalSpent: '1333.50', abandonedAmount: '82.50',
    activeAbandonedCount: 1, cartAmount: '92.55', cartItems: [{ title: '茶具' }],
    latestFulfillmentStatus: 'exception', pinRank: 0, emailSummary: { suppressed: true, awaitingReplyCount: 2 },
    badges: ['exception', 'expired', 'abandoned', 'email_reply', 'unsubscribed'].map((kind) => ({ kind })) }]).html();
  const text = rowText(html);
  assert.match(text, /复购客户/);
  assert.match(text, /已付 \$1,333\.50 待付 \$82\.50/);
  assert.match(text, /已退订 待回 2/);
  assert.match(text, /茶具 加购/);
  assert.equal(text.match(/物流异常/g).length, 1);
  assert.doesNotMatch(text, /物流超时|92\.55|弃单待催付/);
});

test('large paid and pending totals retain precision alongside a binding warning', () => {
  const text = rowText(directory([{
    id: 'large', paidCount: 1, totalSpent: '12345678.90', abandonedAmount: '1234567.89',
    badges: [{ kind: 'unlinked_payment' }], cartAmount: '9.90',
  }]).html());
  assert.match(text, /待绑定付款单/);
  assert.match(text, /已付 \$12,345,678\.90 待付 \$1,234,567\.89/);
  assert.doesNotMatch(text, /\$9\.90/);
});

test('tiers and contact-only leads never imply a sale, a recovery or a cart', () => {
  for (const tier of ['S', 'A', 'B', 'D']) {
    const html = directory([{ id: 'lead', tier, potentialAmount: '999', tags: ['lead_checkout_blur'] }]).html();
    const text = rowText(html);
    assert.match(text, /未命名客户/);
    assert.doesNotMatch(text, /成交客户|弃单客户|加购客户|\$|未采地址|未填|undefined/);
    assert.doesNotMatch(html, /data-crm2-(?:wa|email)-cid/);
    assert.match(text, tier === 'A' ? /高意向线索/ : /已留资/);
  }
  const due = rowText(directory([{ id: 'a', tier: 'D', activeAbandonedCount: 1, abandonedAmount: '129.5', cartAmount: '129.5' }]).html());
  assert.match(due, /弃单客户 未标记 \$129\.50 待付款/);
  assert.equal(due.match(/\$/g).length, 1);
});

test('cart counter, filtering and summary use the historical count or array length, never price alone', () => {
  const items = [
    { id: 'old', tier: 'B', cartCount: 2, cartItems: [{ title: 'Item', qty: 2 }, { title: 'Item ×2' }] },
    { id: 'priced', tier: 'A', cartAmount: '19.90', cartItems: [{ title: 'Item' }] },
    { id: 'gift', cartItems: [{ title: 'Item' }, { title: '礼袋', unitPrice: 0 }] },
    { id: 'sku', cartItems: [{ title: 'Item', sku: 'gift-one' }] },
    { id: 'count', cartCount: '3', cartItems: [] },
    { id: 'fallback', cartCount: 0, cartItems: [{ title: '商品' }] },
    { id: 'amount', cartAmount: '23' },
    { id: 'empty', cartCount: 0, cartItems: [] },
    { id: 'zero-string', cartCount: '0', cartItems: [{ title: '忽略的快照' }] },
  ];
  const list = directory(items);
  assert.match(rowText(list.html()), /普通线索/);
  assert.doesNotMatch(rowText(list.html()), /高意向线索|忽略的快照|\$23\.00/);
  assert.deepEqual(list.update({ filter: 'has_cart' }), ['old', 'priced', 'gift', 'sku', 'count', 'fallback']);
  assert.equal(list.counter.textContent, '6');
  assert.equal(list.tierCount.textContent, String(items.length));
  assert.match(list.toolbar(), /data-crm2-tier="all"[^>]*data-crm2-tip="全部客户等级"[^>]*>全部<b data-crm2-tier-cnt="all"/);
  const text = rowText(list.html());
  assert.equal(text.match(/加购客户/g).length, 6);
  assert.match(text, /\$19\.90 购物车/);
  assert.match(text, /礼袋/);
  assert.doesNotMatch(text, /Item|2 款|弃单客户/);
  assert.doesNotMatch(desktop(list.html()), /Item|2 款/);
  assert.match(mobile(list.html()), /加购客户/);
  assert.doesNotMatch(mobile(list.html()), /Item/);
});

test('the footer tracks A/B potential across all filtered pages, independent of actual paid status', () => {
  const list = directory([
    { id: 'lead', tier: 'B', potentialAmount: '25', cartAmount: '25' },
    { id: 'order', tier: 'A', abandonedAmount: '9', cartAmount: '10' },
    { id: 'return', tier: 'S', totalSpent: '119', paidCount: 2, cartAmount: '27', badges: [{ kind: 'repurchase' }] },
  ], 'agent', { pageSize: 1 });
  assert.match(list.html(), /crm2-table-foot[\s\S]*A\/B 购物车追踪 \$34\.00/);
  assert.doesNotMatch(list.toolbar(), /购物车追踪/);
  list.update({ tier: 'A' });
  assert.match(list.html(), /A\/B 购物车追踪 \$9\.00/);
  list.update({ tier: 'S' });
  assert.doesNotMatch(list.html(), /购物车追踪/);
  assert.match(list.html(), /is-followup">签收回访/);
});

test('standard headers keep the original four sort cycles and the original dropdown in order', () => {
  const list = directory([
    { id: 'paid', paidCount: 1, totalSpent: '10', abandonedAmount: '99', lastContactAt: '2026-12-05' },
    { id: 'lead' },
    { id: 'due', abandonedAmount: '50', cartAmount: '60', firstVisitedAt: '2026-12-01', lastVisitedAt: '2026-12-02' },
    { id: 'cart', cartCount: 1, cartAmount: '20', firstVisitedAt: '2026-12-03' },
  ]);
  const expected = ['default', 'tier_asc', 'spent_desc', 'cart_desc', 'orders_desc', 'last_visit_desc',
    'first_visit_desc', 'last_contact_desc', 'name_asc'];
  const options = () => list.toolbar().match(/<select[^>]*data-crm2-main-sort[^>]*>([\s\S]*?)<\/select>/)[1];
  assert.deepEqual(Array.from(options().matchAll(/value="([^"]+)"/g), (m) => m[1]), expected);
  for (const sort of expected) {
    list.update({ sort });
    assert.ok(options().includes(`value="${sort}" selected`));
  }
  const headers = () => Array.from(list.html().matchAll(/data-crm2-sort-col="([^"]+)"/g), (m) => m[1]);
  const cycles = [['name_desc', 'name_asc'], ['tier_desc', 'tier_asc'],
    ['last_visit_desc', 'first_visit_asc'], ['spent_desc', 'spent_asc']];
  list.update({ sort: 'default' });
  assert.deepEqual(headers(), cycles.map(([desc]) => desc));
  for (const [i, [desc, asc]] of cycles.entries()) {
    for (const key of [desc, asc, 'default']) {
      assert.equal(headers()[i], key);
      list.update({ sort: key });
    }
  }
  assert.match(list.html(), /title="按最近复访降序、首次进站升序、默认顺序切换"/);
  assert.match(list.html(), /title="按累计消费金额排序"/);
  assert.deepEqual(list.update({ sort: 'spent_desc' }), ['paid', 'lead', 'due', 'cart']);
  assert.deepEqual(list.update({ sort: 'spent_asc' }), ['lead', 'due', 'cart', 'paid']);
  assert.deepEqual(list.update({ sort: 'last_visit_desc' }), ['cart', 'due', 'paid', 'lead']);
  assert.deepEqual(list.update({ sort: 'first_visit_asc' }), ['paid', 'lead', 'due', 'cart']);
  assert.equal(list.update({ sort: 'last_contact_desc' })[0], 'paid');
  assert.equal(list.update({ sort: 'cart_desc' })[0], 'paid');
});

test('hover details retain all meaningful products, source, address, tags and visit dates outside visible text', () => {
  const c = { ...customer, addressLine: '测试路 66 号', postalCode: '12345', sourceChannel: '推介',
    mediaBuyerLabel: '投手乙', stores: [{ storeId: 'demo', storeDomain: 'shop.example.test' }],
    tags: ['标签甲', '标签乙'], firstVisitedAt: '2025-01-01', lastVisitedAt: '2026-01-01',
    lastContactAt: '2026-02-01', lastContactBy: '员工乙', cartItems: [{ title: '礼袋' }, { title: 'Item' }],
    followedProducts: [{ title: '围巾' }], viewedProducts: [{ title: '茶具' }], purchasedProducts: [{ title: '咖啡' }] };
  const html = directory([c]).html();
  const tips = Array.from(desktop(html).matchAll(/title="([^"]+)"/g), (m) => m[1]).join(' ');
  for (const detail of ['礼袋', '围巾', '茶具', '咖啡', '推介', '投手乙', 'shop.example.test', '测试路 66 号',
    '邮编：12345', '标签甲、标签乙', '首次进站：2025', '最近复访：2026', '最近联系：2026', '员工乙']) {
    assert.ok(tips.includes(detail), detail);
  }
  assert.doesNotMatch(tips, /Item/);
  assert.doesNotMatch(rowText(html), /围巾|茶具|咖啡|投手乙|shop.example.test|测试路|12345|标签甲|首次进站/);
});

test('dynamic text is escaped, standard row omits technical fields and detailed views keep them', () => {
  const raw = '"><img src=x onerror="bad">';
  const c = { ...customer, id: raw, name: raw, sourceChannel: raw, address: { country: raw }, addressLine: '测试路 66 号',
    birthday: '1980-01-01', followedProducts: [{ title: raw }], lastContactAt: raw };
  const list = directory([c]);
  assert.doesNotMatch(list.html(), /<img|onerror="bad"|1980-01-01/);
  assert.doesNotMatch(rowText(list.html()), /测试路/);
  assert.match(list.html(), /&lt;img/);
  list.update({ viewMode: 'full' });
  assert.match(list.html(), /测试路 66 号/);
  assert.match(list.html(), /lead_checkout_blur/);
  list.update({ viewMode: 'behavior' });
  assert.match(list.html(), /关注商品[\s\S]+购物车商品[\s\S]+浏览商品[\s\S]+购买商品/);
});
