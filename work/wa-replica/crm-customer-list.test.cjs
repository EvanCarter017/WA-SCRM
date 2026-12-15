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
  const dock = { querySelectorAll: () => [], querySelector: () => null };
  const document = {
    ...dock, readyState: 'loading', addEventListener() {},
    getElementById: (id) => id === 'crm2-batch-dock' ? dock : null,
    querySelectorAll: (sel) => sel === '[data-crm2-sig-cnt="has_cart"]' ? [counter] : [],
  };
  script.runInNewContext({ window, document, location: { pathname: '/customers' } });
  const { state, renderUnifiedTableHtml, buildUnifiedToolbarHtml, applyLocalFiltersAndSort } = window.list;
  const scope = role === 'agent' ? 'agent' : 'master';
  Object.assign(state, { user: { role }, customersLoaded: true, allCustomers: items, customers: items }, overrides);
  return {
    html: () => renderUnifiedTableHtml(scope),
    toolbar: () => buildUnifiedToolbarHtml(scope),
    counter,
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

test('one standard row per customer, masked and isolated views use scoped channels', () => {
  const agent = directory([customer]);
  const html = agent.html();
  assert.equal(html.match(/data-crm2-table-row=/g).length, 1);
  assert.match(html, /美国 · FL · 跨站/);
  assert.match(html, /共跟 2 人/);
  assert.match(html, /data-crm2-copy="one@example.test"/);
  assert.match(html, /data-crm2-wa-cid="one" aria-label="发送 WhatsApp 消息/);
  assert.match(html, /data-crm2-email-cid="one" aria-label="查看邮件往来/);
  assert.match(html, /data-crm2-open-cid="one" aria-label="查看客户档案/);
  assert.doesNotMatch(html, /data-crm2-pick-|data-master=|lead_checkout|coupon_offer/);
  const masked = directory([{ ...customer, primaryPhone: '***0124', primaryEmail: 'o***@example.test' }], 'agent',
    { piiStatus: { masked: true, crossIsolated: true } });
  assert.doesNotMatch(masked.html() + masked.toolbar(), /data-crm2-copy|跨站|共跟|甲 · 乙|data-crm2-export-csv|one@example/);
  assert.match(masked.html(), /\*\*\*0124/);
  assert.match(masked.html(), /data-crm2-wa-cid=/);
  const master = directory([customer], 'supervisor').html();
  assert.match(master, /data-crm2-pick-rank="one"/);
  assert.match(master, /data-crm2-pick-status="one"/);
  assert.match(master, /data-master="openCust" data-id="a" data-cid="old-one"/);
  assert.doesNotMatch(master, /data-crm2-wa-cid/);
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
  assert.match(due, /弃单客户 \$129\.50 待付款/);
  assert.equal(due.match(/\$/g).length, 1);
});

test('cart counts, filter and visible type ignore placeholder records while retaining gifts', () => {
  const items = [
    { id: 'old', tier: 'B', cartCount: 2, cartItems: [{ title: 'Item', qty: 2 }, { title: 'Item ×2' }] },
    { id: 'priced', tier: 'A', cartAmount: '19.90', cartItems: [{ title: 'Item' }] },
    { id: 'gift', cartItems: [{ title: 'Item' }, { title: '礼袋', unitPrice: 0 }] },
    { id: 'sku', cartItems: [{ title: 'Item', sku: 'gift-one' }] },
  ];
  const list = directory(items);
  assert.match(rowText(list.html()), /普通线索/);
  assert.doesNotMatch(rowText(list.html()), /高意向线索/);
  assert.deepEqual(list.update({ filter: 'has_cart' }), ['priced', 'gift', 'sku']);
  assert.equal(list.counter.textContent, '3');
  const text = rowText(list.html());
  assert.equal(text.match(/加购客户/g).length, 3);
  assert.match(text, /\$19\.90 购物车/);
  assert.match(text, /礼袋/);
  assert.doesNotMatch(text, /Item|2 款|弃单客户/);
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

test('header sorts follow the visible amount and latest activity, keeping original sort options', () => {
  const list = directory([
    { id: 'paid', paidCount: 1, totalSpent: '10', abandonedAmount: '99', lastContactAt: '2026-12-05' },
    { id: 'lead' },
    { id: 'due', abandonedAmount: '50', cartAmount: '60', firstVisitedAt: '2026-12-01', lastVisitedAt: '2026-12-02' },
    { id: 'cart', cartAmount: '20', firstVisitedAt: '2026-12-03' },
  ]);
  assert.deepEqual(list.update({ sort: 'amount_desc' }), ['due', 'cart', 'paid', 'lead']);
  assert.deepEqual(list.update({ sort: 'amount_asc' }), ['paid', 'cart', 'due', 'lead']);
  assert.deepEqual(list.update({ sort: 'activity_desc' }), ['paid', 'cart', 'due', 'lead']);
  assert.deepEqual(list.update({ sort: 'activity_asc' }), ['due', 'cart', 'paid', 'lead']);
  assert.equal(list.update({ sort: 'spent_desc' })[0], 'paid');
  assert.equal(list.update({ sort: 'last_visit_desc' })[0], 'cart');
  for (const key of ['name_desc', 'tier_desc', 'amount_asc', 'activity_desc', 'spent_asc', 'first_visit_asc']) {
    list.update({ sort: key });
    assert.ok(list.toolbar().includes(`value="${key}" selected`));
  }
});

test('dynamic text is escaped, standard row omits technical fields and detailed views keep them', () => {
  const raw = '"><img src=x onerror="bad">';
  const c = { ...customer, id: raw, name: raw, sourceChannel: raw, address: { country: raw }, addressLine: '测试路 66 号',
    birthday: '1980-01-01', followedProducts: [{ title: raw }], lastContactAt: raw };
  const list = directory([c]);
  assert.doesNotMatch(list.html(), /<img|onerror="bad"|测试路|1980-01-01/);
  assert.match(list.html(), /&lt;img/);
  list.update({ viewMode: 'full' });
  assert.match(list.html(), /测试路 66 号/);
  assert.match(list.html(), /lead_checkout_blur/);
  list.update({ viewMode: 'behavior' });
  assert.match(list.html(), /关注商品[\s\S]+购物车商品[\s\S]+浏览商品[\s\S]+购买商品/);
});
