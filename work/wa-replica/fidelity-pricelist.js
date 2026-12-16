  // ============================================================================
  // Read-only Storefront / HQ Catalog Snapshot & Quote Workbench (Phase 2).
  // Storefront / HQ is the Single Source of Truth for SKUs, prices, stock,
  // US/PR tiered shipping rules, Shipping & Customs Protection, gift tiers,
  // and public coupon presets. SCRM caches a read-only snapshot (synced via
  // fidelity-boot.js -> /api/crm/catalog/snapshot & /api/crm/catalog/sync).
  // Neither pricefile.js nor this module calls a server directly or sends a
  // message automatically; confirmed quotes only populate #composer-text.
  // ============================================================================
  const PRICE_QUOTE_ROWS = 50;
  const PRICE_MATCH_VISIBLE = 3;
  const priceMatchExpanded = new Set();
  const priceView = {
    query: '',
    category: 'all',
    quote: '',
    picked: [],
    region: 'US',
    shippingRuleCode: '',
    shippingAuto: true,
    shipping: '',
    shippingBadInput: false,
    protectionOn: false,
    includeGifts: false,
    coupons: [],
    syncing: false,
    rulesOpen: false,
    quoteList: null,
  };
  ui.pageSizes.prices ||= 20;

  const priceValidList = list => (list && Array.isArray(list.rows) && Array.isArray(list.columns?.prices) ? list : null);
  function priceList() {
    return priceValidList(data.priceList);
  }
  function sharedPriceList() {
    return priceValidList(window.WA_SITE?.shared?.priceList);
  }
  function rawCatalogSnapshot() {
    const c = window.WA_SITE?.catalog;
    return c && typeof c === 'object' ? c : null;
  }
  function catalogPriceList() {
    const cat = rawCatalogSnapshot();
    if (!cat?.available || !Array.isArray(cat.items) || !cat.items.length) return null;
    const cur = String(cat.currency || 'USD').trim().toUpperCase() || 'USD';
    const rows = cat.items
      .filter(it => it && it.status !== 'inactive')
      .map(it => {
        const sku = String(it.sku || it.shortCode || '').trim();
        const name = String(it.productName || it.displayTitle || sku).trim();
        const spec = String(it.spec || '').trim();
        const img = String(it.imageUrl || '').trim();
        return {
          code: sku,
          spu: String(it.spu || '').trim(),
          name,
          spec,
          category: String(it.category || '').trim(),
          imageUrl: (img.startsWith('/api/crm/catalog/image') || img.startsWith('/')) ? img : '',
          compareAtPrice: it.compareAtPrice ? String(it.compareAtPrice) : '',
          stockStatus: String(it.stockStatus || 'in_stock'),
          aliases: Array.isArray(it.aliases) ? it.aliases : [],
          tierPricing: Array.isArray(it.tierPricing) ? it.tierPricing : [],
          prices: [String(it.unitPrice ?? '')],
        };
      })
      .filter(r => r.code || r.name);
    if (!rows.length) return null;
    return {
      file: '独立站实时报价快照',
      at: cat.syncedAt || cat.generatedAt || '',
      by: '独立站 / HQ',
      currency: cur,
      isCatalogSnapshot: true,
      snapshotVersion: String(cat.snapshotVersion || ''),
      stale: Boolean(cat.stale),
      lastError: String(cat.lastError || ''),
      columns: { code: 'SKU', name: '产品名称', spec: '规格', prices: [`官网售价 (${cur})`] },
      rows,
    };
  }
  // Primary source is always the read-only Storefront/HQ snapshot; legacy manual lists only act as offline fallback.
  function effectivePriceList() {
    return catalogPriceList() || sharedPriceList() || priceList() || null;
  }
  function activeQuoteList() {
    return effectivePriceList();
  }
  // Snapshot of the list currently displayed in an open quote dialog so background refreshes never shift row indexes.
  function priceQuoteList() {
    return priceValidList(priceView.quoteList) || activeQuoteList();
  }

  // Letters and digits only, in lower case: "PRD-A 01" is found by "prda01".
  const priceFold = value => String(value ?? '').toLowerCase().replace(/[\s\-_./]+/g, '');
  function priceMatches(query, list = effectivePriceList(), category = 'all') {
    if (!list) return [];
    let base = list.rows;
    if (category && category !== 'all') {
      base = base.filter(e => String(e.category || '') === category);
    }
    const words = String(query || '').trim().split(/\s+/).map(priceFold).filter(Boolean);
    if (!words.length) return base;
    const whole = words.join('');
    const found = base.filter(entry => {
      const hay = [entry.code, entry.spu, entry.name, entry.spec, entry.category, ...(Array.isArray(entry.aliases) ? entry.aliases : [])].map(priceFold).join(' ');
      return words.every(word => hay.includes(word));
    });
    return [...found.filter(entry => priceFold(entry.code).startsWith(whole)), ...found.filter(entry => !priceFold(entry.code).startsWith(whole))];
  }

  const PRICE_CURRENCY = /US\$|HK\$|[$€£¥₹₽₩₫฿]|\b(?:USD|EUR|GBP|CNY|RMB|HKD|JPY|AUD|CAD|SGD|MXN|BRL|INR|AED|SAR)\b/i;
  const PRICE_CURRENCY_WORDS = [[/美元|美金/, '$'], [/欧元/, '€'], [/英镑/, '£'], [/人民币/, '¥']];
  function priceMoney(label, value) {
    const sign = PRICE_CURRENCY.exec(label || '')?.[0] || PRICE_CURRENCY_WORDS.find(([word]) => word.test(label || ''))?.[1] || '';
    return !sign || /[$€£¥]/.test(value) ? value : /^[A-Za-z]{3}$/.test(sign) ? `${sign.toUpperCase()} ${value}` : sign + value;
  }
  const priceColumnName = label => String(label || '').replace(PRICE_CURRENCY, '').replace(/[（(]\s*[）)]/g, '').replace(/\s+/g, ' ').trim();
  const PRICE_CURRENCIES = [['USD', '美元'], ['EUR', '欧元'], ['CNY', '人民币'], ['GBP', '英镑'], ['HKD', '港币'], ['JPY', '日元'], ['AUD', '澳元'], ['CAD', '加元'], ['SGD', '新加坡元'], ['MXN', '墨西哥比索'], ['BRL', '巴西雷亚尔'], ['INR', '印度卢比'], ['AED', '阿联酋迪拉姆'], ['SAR', '沙特里亚尔'], ['RUB', '俄罗斯卢布'], ['KRW', '韩元'], ['VND', '越南盾'], ['THB', '泰铢']];
  const PRICE_SIGN_CODES = { 'US$': 'USD', 'HK$': 'HKD', $: 'USD', '€': 'EUR', '£': 'GBP', '¥': 'CNY', '₹': 'INR', '₽': 'RUB', '₩': 'KRW', '₫': 'VND', '฿': 'THB', RMB: 'CNY' };
  const PRICE_SYMBOLS = { USD: '$', EUR: '€', GBP: '£', CNY: '¥', JPY: 'JP¥', HKD: 'HK$', AUD: 'A$', CAD: 'C$', SGD: 'S$', MXN: 'MX$', BRL: 'R$', INR: '₹', RUB: '₽', KRW: '₩', VND: '₫', THB: '฿' };
  function priceHeaderCurrency(label) {
    const sign = PRICE_CURRENCY.exec(label || '')?.[0]?.toUpperCase();
    const word = PRICE_CURRENCY_WORDS.find(([pattern]) => pattern.test(label || ''))?.[1];
    return sign ? PRICE_SIGN_CODES[sign] || sign : PRICE_SIGN_CODES[word] || '';
  }
  const priceCurrencyLabel = code => `${code} ${PRICE_CURRENCIES.find(([known]) => known === code)?.[1] || ''}`.trim();
  function priceShown(list, at, value) {
    if (list.currency === undefined) return priceMoney(list.columns.prices[at], value);
    return list.currency && !/[$€£¥]/.test(value) ? (PRICE_SYMBOLS[list.currency] || list.currency + ' ') + value : value;
  }
  const priceHead = (list, label, i) => (list.currency === undefined ? label || `价格 ${i + 1}` : `${priceColumnName(label) || `价格 ${i + 1}`}${list.currency ? `（${list.currency}）` : ''}`);
  const priceHeads = list => [list.columns.code || '简称', ...(list.columns.name ? [list.columns.name] : []), ...(list.columns.spec ? [list.columns.spec] : []), ...list.columns.prices.map((label, i) => priceHead(list, label, i))];
  const priceCells = (list, entry) => [entry.code, ...(list.columns.name ? [entry.name] : []), ...(list.columns.spec ? [entry.spec] : []), ...list.columns.prices.map((label, i) => entry.prices[i] || '')];
  function priceLine(list, entry, at, value = entry.prices[at]) {
    const label = list.columns.prices[at] || '';
    const column = list.columns.prices.length > 1 ? priceColumnName(label) : '';
    return `${[entry.name, entry.code].filter(Boolean).join(' ')}${entry.spec ? ` (${entry.spec})` : ''}: ${priceShown(list, at, value)}${column ? ` (${column})` : ''}`;
  }

  const PRICE_SINGLE = /^[-+]?(?:US\$|HK\$|[$€£¥₹₽₩₫฿]\s?)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?:\s?(?:US\$|HK\$|[$€£¥₹₽₩₫฿]))?$/;
  const priceNumber = value => {
    const m = PRICE_SINGLE.exec(String(value ?? '').trim());
    if (!m) return NaN;
    return Number(m[1].replace(/,/g, '') + (m[2] ? '.' + m[2] : ''));
  };
  const priceUnitFigure = number => (Number.isFinite(number) ? String(Number(number.toFixed(6))) : '');
  const priceFigure = number => {
    if (!Number.isFinite(number)) return '';
    if (number > 0 && number < 0.01) return String(Number(number.toFixed(4)));
    const rounded = Number(number.toFixed(2));
    return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2);
  };
  const priceValid = item => /^\d+$/.test(item.qty) && Number(item.qty) >= 1 && /^\d+(\.\d+)?$/.test(item.price);
  const priceAmount = item => {
    const raw = Number(item.qty) * Number(item.price);
    return Number.isFinite(raw) ? Number(raw.toFixed(raw > 0 && raw < 0.01 ? 4 : 2)) : NaN;
  };
  const priceMixedCurrencies = (list, items) => {
    if (!list || list.currency !== undefined || items.length < 2) return false;
    const seen = new Set(items.map(item => priceHeaderCurrency(list.columns.prices[item.at] || '')));
    return seen.size > 1;
  };

  // ---- Storefront rule evaluators (Shipping tiers, Protection tiers, Gift tiers, Coupons) ----
  function priceDetectCustomerRegion(c) {
    if (!c) return 'US';
    const rawPhone = String(c.phone || c.waChat || '').replace(/\D+/g, '');
    if (/^1?(?:787|939)\d{7}$/.test(rawPhone)) return 'PR';
    const lang = String(c.language || '').toLowerCase();
    if (/es-pr|波多黎各|puerto\s*rico/.test(lang)) return 'PR';
    const st = String(c.state || c.country || '').toUpperCase();
    if (st === 'PR') return 'PR';
    return 'US';
  }
  function priceMatchTierFee(tiers, subtotal, fallbackFee = 0) {
    if (!Number.isFinite(subtotal)) return NaN;
    if (Array.isArray(tiers) && tiers.length) {
      for (const t of tiers) {
        const min = t.minSubtotal !== undefined && t.minSubtotal !== null && t.minSubtotal !== '' ? Number(t.minSubtotal) : -Infinity;
        const max = t.maxSubtotal !== undefined && t.maxSubtotal !== null && t.maxSubtotal !== '' ? Number(t.maxSubtotal) : Infinity;
        if (subtotal >= min - 1e-6 && subtotal <= max + 1e-6) {
          const fee = Number(t.fee);
          if (Number.isFinite(fee)) return Number(fee.toFixed(2));
        }
      }
      const last = tiers[tiers.length - 1];
      if (last && Number.isFinite(Number(last.fee))) return Number(Number(last.fee).toFixed(2));
    }
    const fb = Number(fallbackFee);
    return Number.isFinite(fb) ? Number(fb.toFixed(2)) : 0;
  }
  function priceRuleRegions(r) {
    if (Array.isArray(r?.regions) && r.regions.length) return r.regions.map(x => String(x).toUpperCase());
    if (typeof r?.region === 'string' && r.region.trim()) return [r.region.trim().toUpperCase()];
    return [];
  }
  function priceShippingRulesForRegion(region = priceView.region) {
    const cat = rawCatalogSnapshot();
    const rules = Array.isArray(cat?.shippingRules) ? cat.shippingRules : [];
    const rUp = String(region || 'US').toUpperCase();
    const filtered = rules.filter(r => {
      const regs = priceRuleRegions(r);
      return !regs.length || regs.includes(rUp);
    });
    return filtered.length ? filtered : rules;
  }
  function priceActiveShippingRule() {
    if (!priceView.shippingRuleCode) return null;
    const rules = priceShippingRulesForRegion(priceView.region);
    return rules.find(r => String(r.code || r.id || '') === priceView.shippingRuleCode) || null;
  }
  function priceCalcProtectionFee(subtotal) {
    const pr = rawCatalogSnapshot()?.protectionRule;
    if (!pr || pr.enabled === false || !Number.isFinite(subtotal) || subtotal <= 0) return 0;
    return priceMatchTierFee(pr.tiers, subtotal, pr.minFee || 0);
  }
  function priceEvaluateGifts(subtotal, region = priceView.region) {
    const rules = Array.isArray(rawCatalogSnapshot()?.giftRules) ? rawCatalogSnapshot().giftRules : [];
    const rUp = String(region || 'US').toUpperCase();
    const regRules = rules
      .filter(g => {
        const regs = priceRuleRegions(g);
        return !regs.length || regs.includes(rUp);
      })
      .sort((a, b) => Number(a.minSubtotal || 0) - Number(b.minSubtotal || 0));
    if (!regRules.length || !Number.isFinite(subtotal)) return { unlocked: [], next: null, gap: 0 };
    const unlocked = regRules.filter(g => subtotal + 1e-6 >= Number(g.minSubtotal || 0));
    const next = regRules.find(g => subtotal + 1e-6 < Number(g.minSubtotal || 0)) || null;
    const gap = next ? Math.max(0, Number((Number(next.minSubtotal || 0) - subtotal).toFixed(2))) : 0;
    return { unlocked, next, gap };
  }
  function priceSyncAutoShipping(list, items) {
    if (!priceView.shippingAuto || !priceView.shippingRuleCode) return;
    const rule = priceActiveShippingRule();
    if (!rule) return;
    const sub = priceSubtotalNumber(list, items);
    if (!Number.isFinite(sub)) return;
    const fee = priceMatchTierFee(rule.tiers, sub, rule.fee);
    if (Number.isFinite(fee)) {
      priceView.shipping = fee === 0 ? '0' : priceFigure(fee);
      priceView.shippingBadInput = false;
    }
  }

  const priceShippingValid = raw => raw === '' || /^\d+(\.\d+)?$/.test(raw);
  const priceShippingShowInvalid = () => Boolean(priceView.shippingBadInput) || !priceShippingValid(priceView.shipping);
  const priceShippingNumber = raw => (priceView.shippingBadInput ? NaN : (raw === '' ? 0 : (priceShippingValid(raw) ? Number(Number(raw).toFixed(2)) : NaN)));
  const priceCouponValid = c => Boolean(c) && !c.badInput && (c.mode === 'amount' || c.mode === 'percent') && /^\d+(\.\d+)?$/.test(String(c.value ?? '')) && (c.mode !== 'percent' || Number(c.value) <= 100);
  const priceCouponShowInvalid = c => Boolean(c) && (Boolean(c.badInput) || (String(c.value ?? '') !== '' && !priceCouponValid(c)));
  const priceCouponAmount = (c, subtotal) => {
    if (!priceCouponValid(c) || !Number.isFinite(subtotal)) return NaN;
    const v = Number(c.value);
    if (c.mode === 'percent') return Number(((subtotal * v) / 100).toFixed(2));
    return Number(v.toFixed(2));
  };
  const priceSubtotalNumber = (list, items) => {
    if (!items.length || !items.every(priceValid) || priceMixedCurrencies(list, items)) return NaN;
    return items.reduce((acc, item) => acc + Math.round(priceAmount(item) * 10000), 0) / 10000;
  };
  const priceQuoteSummary = (list, items) => {
    const subtotal = priceSubtotalNumber(list, items);
    if (!Number.isFinite(subtotal)) return { valid: false, subtotal: NaN, shipping: NaN, protection: 0, discount: NaN, total: NaN, clamped: false, hasAdjust: false, coupons: [] };
    const shipping = priceShippingNumber(priceView.shipping);
    const protection = priceView.protectionOn ? priceCalcProtectionFee(subtotal) : 0;
    const coupons = priceView.coupons.map(c => ({ ...c, amount: priceCouponAmount(c, subtotal) }));
    if (!Number.isFinite(shipping) || coupons.some(c => !Number.isFinite(c.amount))) {
      return { valid: false, subtotal, shipping, protection, discount: NaN, total: NaN, clamped: false, hasAdjust: false, coupons };
    }
    const discount = coupons.reduce((acc, c) => acc + Math.round(c.amount * 10000), 0) / 10000;
    const rawTotal = (Math.round(subtotal * 10000) + Math.round(shipping * 10000) + Math.round(protection * 10000) - Math.round(discount * 10000)) / 10000;
    const clamped = rawTotal < 0;
    const total = clamped ? 0 : rawTotal;
    const hasAdjust = shipping > 0 || (priceView.shippingRuleCode && shipping === 0) || protection > 0 || coupons.some(c => c.amount > 0);
    return { valid: true, subtotal, shipping, protection, discount, total, clamped, hasAdjust, coupons };
  };
  const priceTotalText = (list, items) => {
    const sum = priceQuoteSummary(list, items);
    if (!sum.valid) return '—';
    return priceShown(list, items[0].at, priceFigure(sum.total));
  };

  function priceStockBadgeHtml(stockStatus) {
    const s = String(stockStatus || 'in_stock').toLowerCase();
    if (s === 'out_of_stock') return '<span class="price-stock-pill is-oos">缺货</span>';
    if (s === 'low_stock') return '<span class="price-stock-pill is-low">低库存</span>';
    return '<span class="price-stock-pill is-ok">现货</span>';
  }
  function priceThumbHtml(entry) {
    const code = String(entry.code || entry.name || 'SKU').slice(0, 5).toUpperCase();
    if (entry.imageUrl && entry.imageUrl.startsWith('/')) {
      return `<img class="price-thumb-img" src="${esc(entry.imageUrl)}" data-thumb-code="${esc(code)}" alt="" loading="lazy">`;
    }
    return `<span class="price-thumb-ph" aria-hidden="true">${esc(code)}</span>`;
  }

  // ---- page: #prices (价格表 · 独立站只读报价快照) ----
  function priceRulesSummaryHTML() {
    const cat = rawCatalogSnapshot();
    if (!cat?.available) return '';
    const ships = Array.isArray(cat.shippingRules) ? cat.shippingRules : [];
    const pr = cat.protectionRule;
    const gifts = Array.isArray(cat.giftRules) ? cat.giftRules : [];
    const coupons = Array.isArray(cat.couponPresets) ? cat.couponPresets : [];
    if (!ships.length && !pr && !gifts.length && !coupons.length) return '';
    const shipCards = ships.map(r => {
      const regs = priceRuleRegions(r);
      const reg = regs.length ? `[${regs.join('/')}] ` : '';
      const tierStr = Array.isArray(r.tiers) && r.tiers.length
        ? r.tiers.map(t => {
            const fee = Number(t.fee) === 0 ? '免邮' : `$${Number(t.fee).toFixed(0)}`;
            if (t.minSubtotal && t.maxSubtotal) return `$${Number(t.minSubtotal).toFixed(0)}–$${Number(t.maxSubtotal).toFixed(0)}: ${fee}`;
            if (t.minSubtotal) return `≥$${Number(t.minSubtotal).toFixed(0)}: ${fee}`;
            if (t.maxSubtotal) return `≤$${Number(t.maxSubtotal).toFixed(0)}: ${fee}`;
            return fee;
          }).join(' · ')
        : `$${r.fee}`;
      return `<div class="price-rule-line"><strong>${esc(reg + (r.label || r.code))}</strong><span>${esc(tierStr)}</span></div>`;
    }).join('');
    const protStr = pr && Array.isArray(pr.tiers) && pr.tiers.length
      ? pr.tiers.map(t => {
          const fee = `$${Number(t.fee).toFixed(2)}`;
          if (t.minSubtotal && t.maxSubtotal) return `$${Number(t.minSubtotal).toFixed(0)}–$${Number(t.maxSubtotal).toFixed(0)}: ${fee}`;
          if (t.minSubtotal) return `≥$${Number(t.minSubtotal).toFixed(0)}: ${fee}`;
          return `≤$${Number(t.maxSubtotal).toFixed(0)}: ${fee}`;
        }).join(' · ')
      : '';
    const giftStr = gifts.map(g => `<div class="price-rule-line"><span>${esc(g.label || `${g.giftSku} ×${g.giftQty || 1}`)}</span></div>`).join('');
    const couponStr = coupons.map(c => `<span class="price-coupon-tag"><code>${esc(c.code)}</code> ${c.type === 'percent' ? `${esc(c.value)}% off` : `-$${esc(c.value)}`}${Number(c.minSubtotal) > 0 ? ` (满$${Number(c.minSubtotal).toFixed(0)})` : ''}</span>`).join('');
    return `<details class="price-rules-strip" data-price-rules-strip${priceView.rulesOpen ? ' open' : ''}>
      <summary>
        <strong>独立站配套规则速查</strong>
        <span>${ships.length} 套运费 · ${pr?.tiers?.length || 0} 档保障费 · ${gifts.length} 档满赠 · ${coupons.length} 个公开优惠码（聊单报价弹窗自动套用）</span>
      </summary>
      <div class="price-rules-grid">
        ${ships.length ? `<div class="price-rule-box"><h5>运费阶梯</h5>${shipCards}</div>` : ''}
        ${protStr ? `<div class="price-rule-box"><h5>${esc(pr.label || 'Shipping & Customs Protection')}</h5><div class="price-rule-line"><span>${esc(protStr)}</span></div></div>` : ''}
        ${gifts.length ? `<div class="price-rule-box"><h5>满赠门槛</h5>${giftStr}</div>` : ''}
        ${coupons.length ? `<div class="price-rule-box"><h5>公开优惠码</h5><div class="price-coupon-tags">${couponStr}</div></div>` : ''}
      </div>
    </details>`;
  }

  function priceTableHTML() {
    const list = effectivePriceList();
    const found = priceMatches(priceView.query, list, priceView.category);
    if (!list) {
      return fidTable('price-table', ['序号', '商品', '规格', '分类', '官网售价', '库存'], '', '尚未同步独立站报价快照，请点击上方「立即同步最新报价」。', true, 'FileText');
    }
    if (list.isCatalogSnapshot) {
      const heads = ['序号', '商品（SKU / 名称）', '规格', '分类', `官网售价（${list.currency || 'USD'}）`, '库存状态'].map(esc);
      const rows = paged(found, 'prices').map((entry, i) => {
        const priceVal = entry.prices[0] || '';
        const shownPrice = priceVal ? priceShown(list, 0, priceVal) : '—';
        const cmpNum = Number(entry.compareAtPrice || 0);
        const curNum = Number(priceVal || 0);
        const cmpHtml = Number.isFinite(cmpNum) && cmpNum > curNum ? `<del class="price-compare-at">${esc(priceShown(list, 0, priceFigure(cmpNum)))}</del>` : '';
        return `<tr>
          <td>${rowNumber('prices', i)}</td>
          <td><div class="price-cat-cell"><div class="price-thumb">${priceThumbHtml(entry)}</div><div class="price-cat-main"><strong>${esc(entry.name || entry.code)}</strong><div class="price-cat-sub"><code>${esc(entry.code)}</code>${entry.spu ? ` <span>SPU ${esc(entry.spu)}</span>` : ''}</div></div></div></td>
          <td>${esc(entry.spec || '—')}</td>
          <td>${entry.category ? `<span class="price-cat-badge">${esc(entry.category)}</span>` : '—'}</td>
          <td class="price-num-cell"><strong>${esc(shownPrice)}</strong>${cmpHtml}</td>
          <td>${priceStockBadgeHtml(entry.stockStatus)}</td>
        </tr>`;
      }).join('');
      return fidTable('price-table', heads, rows, '没有匹配的产品', true, 'FileText') + fidPager(found.length, 'prices', [20, 50, 100]);
    }
    const heads = ['序号', ...priceHeads(list)].map(esc);
    const rows = paged(found, 'prices').map((entry, i) => `<tr><td>${rowNumber('prices', i)}</td>${priceCells(list, entry).map(cell => `<td>${esc(cell || '—')}</td>`).join('')}</tr>`).join('');
    return fidTable('price-table', heads, rows, '没有匹配的产品', true, 'FileText') + fidPager(found.length, 'prices', [20, 50, 100]);
  }

  function renderPriceList() {
    const cat = rawCatalogSnapshot();
    const list = effectivePriceList();
    const legacyMine = priceList();
    const isSnap = Boolean(list?.isCatalogSnapshot);
    const categories = isSnap
      ? Array.from(new Set(list.rows.map(r => r.category).filter(Boolean)))
      : [];
    if (priceView.category !== 'all' && !categories.includes(priceView.category)) priceView.category = 'all';

    const banner = isSnap
      ? `<div class="price-shared-banner${list.stale ? ' is-override' : ''}" data-price-catalog-banner>
          <strong>独立站实时报价快照（只读真源）</strong>
          <span>版本 <code>${esc(list.snapshotVersion || '—')}</code> · 共 <strong>${list.rows.length}</strong> 个在售商品（${esc(priceCurrencyLabel(list.currency || 'USD'))}） · 同步于 ${esc(list.at ? fidDate(list.at) : '—')}${list.stale ? ' · 快照已超 24 小时，建议点击刷新' : ''}${list.lastError ? ` · 最近同步异常：${esc(list.lastError)}` : ''}</span>
        </div>`
      : `<div class="price-shared-banner is-override" data-price-catalog-banner>
          <strong>等待同步独立站报价快照</strong>
          <span>${cat?.lastError ? `最近同步提示：${esc(cat.lastError)} · ` : ''}请点击下方「立即同步最新报价」从独立站 / HQ 拉取最新商品价格与优惠规则。${list ? `（当前临时降级展示历史缓存表 ${list.rows.length} 项）` : ''}</span>
        </div>`;

    const catPills = categories.length > 1
      ? `<div class="price-cat-chips" role="tablist" aria-label="商品分类">
          <button type="button" class="price-cat-chip${priceView.category === 'all' ? ' active' : ''}" data-action="priceCategory" data-id="all">全部 (${list.rows.length})</button>
          ${categories.map(catName => {
            const cnt = list.rows.filter(r => r.category === catName).length;
            return `<button type="button" class="price-cat-chip${priceView.category === catName ? ' active' : ''}" data-action="priceCategory" data-id="${esc(catName)}">${esc(catName)} (${cnt})</button>`;
          }).join('')}
        </div>`
      : '';

    return `<section class="fid-page"><div class="fid-panel price-panel">
      ${fidHead('价格表', '商品目录、售价、库存、运费档位、保障费、满赠门槛与公开优惠码均由独立站 / HQ 自动同步（只读快照，无需手工上传 Excel）。')}
      ${banner}
      <div class="fid-actions price-toolbar">
        ${fidButton(priceView.syncing ? '正在同步…' : '立即同步最新报价', 'priceSyncCatalog', 'RefreshCw', 'blue', priceView.syncing ? 'disabled' : '')}
        <input type="search" class="fid-input" id="price-search" aria-label="搜索价格表" placeholder="搜索 SKU / SPU / 商品名称 / 规格" value="${esc(priceView.query)}" ${list ? '' : 'disabled'}>
        ${legacyMine ? fidButton('彻底删除旧手工表', 'priceClear', 'Trash2') : ''}
      </div>
      ${priceRulesSummaryHTML()}
      ${catPills}
      <div class="fid-table-card" id="price-table-card">${priceTableHTML()}</div>
    </div></section>`;
  }

  function priceRefreshTable() {
    const card = $('#price-table-card');
    if (!card) return;
    card.innerHTML = priceTableHTML();
    paintIcons(card);
  }

  // ---- conversation: the button "报价", its dialog, and inline bubble quote match box ----
  function priceQuoteButton() {
    return `<button type="button" class="price-quote-button" data-action="priceQuote" aria-label="报价" title="从独立站实时报价快照选择产品，把报价放入消息框">${icon('ListOrdered')}<span>报价</span></button>`;
  }
  function priceMatchSources() {
    const active = effectivePriceList();
    return active ? [{ src: active.isCatalogSnapshot ? 'catalog' : 'legacy', list: active }] : [];
  }
  function priceMatchDollar(list, at, value) {
    const shown = priceShown(list, at, value);
    if (!shown) return '';
    return /[$€£¥₹₽₩₫฿]|^[A-Z]{2,3}\s/.test(shown) ? shown : `$${shown}`;
  }
  function priceMatchMessageText(c, m) {
    if (!m || m.revoked) return '';
    const body = typeof openwaCaption === 'function' ? openwaCaption(c, m) : (m.text || '');
    return String(body || m.transcript || '').trim();
  }
  function priceMatchSideHTML(c, m) {
    const matcher = window.WA_PRICE_FILE?.match;
    if (typeof matcher !== 'function') return '';
    const text = priceMatchMessageText(c, m);
    if (!text) return '';
    const sources = priceMatchSources();
    if (!sources.length) return '';
    const found = [], seen = new Set();
    for (const { src, list } of sources) {
      for (const hit of matcher(text, list, { limit: 16 })) {
        const key = priceFold(hit.code || hit.name);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const priceText = priceMatchDollar(list, hit.at, hit.price);
        if (!priceText) continue;
        found.push({ src, hit, priceText });
      }
    }
    if (!found.length) return '';
    const msgKey = String(m.id || m.wa || `${m.side || ''}:${m.at || ''}:${text.slice(0, 24)}`);
    const expanded = priceMatchExpanded.has(msgKey);
    const shown = expanded ? found : found.slice(0, PRICE_MATCH_VISIBLE);
    const rest = found.length - shown.length;
    const rows = shown.map(({ hit, priceText }) => {
      const tip = [hit.name && hit.name !== hit.code ? hit.name : '', hit.spec, priceText].filter(Boolean).join(' · ');
      return `<div class="wa-pm-item" title="${esc(tip || hit.code)}"><strong class="wa-pm-code">${esc(hit.code)}</strong><span class="wa-pm-price">${esc(priceText)}</span></div>`;
    }).join('');
    const toggle = found.length > PRICE_MATCH_VISIBLE
      ? `<button type="button" class="wa-pm-more" data-action="priceMatchExpand" data-id="${esc(msgKey)}">${expanded ? '收起' : `展开其余 ${rest} 项`}</button>`
      : '';
    return `<aside class="wa-price-match-box" aria-label="匹配报价">${rows}${toggle}</aside>`;
  }

  function priceQuoteRows() {
    const list = priceQuoteList();
    if (!list) return `<div class="price-quote-empty"><p>尚未同步独立站报价快照。</p>${fidButton('立即同步最新报价', 'priceSyncCatalog', 'RefreshCw', 'blue')}</div>`;
    const found = priceMatches(priceView.quote, list, 'all');
    if (!found.length) return '<div class="price-quote-empty"><p>没有匹配的产品</p></div>';
    const several = list.columns.prices.length > 1;
    const rows = found.slice(0, PRICE_QUOTE_ROWS).map(entry => {
      const row = list.rows.indexOf(entry), picked = priceView.picked.some(item => item.row === row);
      const prices = entry.prices.map((value, at) => (value ? `<span>${several && priceColumnName(list.columns.prices[at]) ? `<small>${esc(priceColumnName(list.columns.prices[at]))}</small> ` : ''}${esc(priceShown(list, at, value))}</span>` : '')).join('');
      const oosBadge = entry.stockStatus === 'out_of_stock' ? ' <span class="price-stock-pill is-oos">缺货</span>' : (entry.stockStatus === 'low_stock' ? ' <span class="price-stock-pill is-low">低库存</span>' : '');
      const thumb = list.isCatalogSnapshot ? `<span class="price-thumb is-sm">${priceThumbHtml(entry)}</span>` : '';
      return `<li class="price-quote-row"><label class="price-quote-product"><input type="checkbox" data-price-pick="${row}" ${picked ? 'checked' : ''}>${thumb}<strong>${esc(entry.code)}</strong>${entry.name ? ` <span>${esc(entry.name)}</span>` : ''}${entry.spec ? ` <small>${esc(entry.spec)}</small>` : ''}${oosBadge}</label><span class="price-quote-prices">${prices}</span></li>`;
    }).join('');
    const more = found.length - PRICE_QUOTE_ROWS;
    return `<ul class="price-quote-list">${rows}</ul>${more > 0 ? `<p class="price-note">还有 ${more} 个产品未显示，请继续输入以缩小范围。</p>` : ''}`;
  }
  function priceQuoteCount() {
    const count = $('#price-quote-count'), button = $('#price-quote-confirm');
    if (count) count.textContent = `已选 ${priceView.picked.length} 项`;
    if (button) button.disabled = !priceView.picked.length;
  }
  function priceQuoteShow() {
    const active = priceQuoteList();
    const isSnap = Boolean(active?.isCatalogSnapshot);
    const sourceBar = isSnap
      ? `<div class="price-source-bar">
          <p class="price-source-tag"><span class="fid-shared-badge">独立站实时快照</span> 共 ${active.rows.length} 个产品${active.at ? ` · 同步于 ${esc(fidDate(active.at))}` : ''}${active.stale ? ' · 建议刷新' : ''}</p>
          <button type="button" class="fid-btn slim" data-action="priceSyncCatalog"${priceView.syncing ? ' disabled' : ''}>${priceView.syncing ? '同步中…' : '同步最新'}</button>
        </div>`
      : active
        ? `<p class="price-source-tag"><span class="fid-shared-badge">缓存价格表</span> ${esc(active.file || '')}（共 ${active.rows.length} 个产品）</p>`
        : '';
    fidDialog('报价', `<div class="modal-body price-quote">
      ${sourceBar}
      <input type="search" class="fid-input" id="price-quote-search" aria-label="查找产品" placeholder="输入 SKU / 名称 / 规格查找（例如 TR30、BB30）" value="${esc(priceView.quote)}" ${active ? '' : 'disabled'}>
      <p class="price-note">勾选左侧方框选择产品，可以多选；查找其他产品时，已选的保留。点击「确认」后自动套用独立站运费阶梯、保障费、满赠与优惠码，放入消息框后不会自动发送。</p>
      <div id="price-quote-rows">${priceQuoteRows()}</div>
    </div>`, `<span class="fid-small-note" id="price-quote-count">已选 ${priceView.picked.length} 项</span>${fidButton('确认', 'priceConfirm', '', 'blue', `id="price-quote-confirm" ${priceView.picked.length ? '' : 'disabled'}`)}${fidButton('关 闭', 'close')}`, true);
    $('#price-quote-search')?.focus();
  }
  function priceQuoteOpen() {
    const c = selectedCustomer();
    if (!c || !$('#composer-text')) return;
    const region = priceDetectCustomerRegion(c);
    const regRules = priceShippingRulesForRegion(region);
    const defRule = regRules.find(r => r.isDefault || r.default) || regRules[0] || null;
    Object.assign(priceView, {
      quote: '',
      picked: [],
      region,
      shippingRuleCode: defRule ? String(defRule.code || defRule.id || '') : '',
      shippingAuto: Boolean(defRule),
      shipping: '',
      shippingBadInput: false,
      protectionOn: false,
      includeGifts: false,
      coupons: [],
    });
    priceView.quoteList = activeQuoteList();
    priceQuoteShow();
    window.WA_SITE?.refreshCatalog?.(false)?.then(() => {
      if (!$('#dialog')?.open || !$('#price-quote-rows') || priceView.picked.length > 0) return;
      const next = activeQuoteList();
      if (next && next.snapshotVersion !== priceView.quoteList?.snapshotVersion) {
        priceView.quoteList = next;
        priceQuoteShow();
      }
    });
  }
  window.addEventListener('wa-shared-updated', () => {
    if ($('#dialog')?.open) return;
    if (ui.view === 'inbox') openwaRefresh();
    else if (['prices', 'ai', 'tags', 'customers', 'followups', 'tag-stats'].includes(ui.view)) render();
  });
  window.addEventListener('wa-catalog-updated', () => {
    if ($('#dialog')?.open) {
      if ($('#price-quote-rows') && priceView.picked.length === 0) {
        priceView.quoteList = activeQuoteList();
        priceQuoteShow();
      }
      return;
    }
    if (ui.view === 'inbox') openwaRefresh();
    else if (ui.view === 'prices') render();
  });

  function priceConfirmOpen(focusSelector = '') {
    const list = priceQuoteList();
    priceView.picked = priceView.picked.filter(item => list?.rows[item.row]?.prices[item.at]);
    const items = priceView.picked, several = list && list.columns.prices.length > 1;
    const mixed = priceMixedCurrencies(list, items);
    priceSyncAutoShipping(list, items);
    const sum = priceQuoteSummary(list, items);
    const ready = items.length > 0 && items.every(priceValid) && (mixed || sum.valid);
    const sampleAt = items[0]?.at ?? 0;
    const fmt = n => (Number.isFinite(n) && list ? priceShown(list, sampleAt, priceFigure(n)) : '—');
    const rows = items.map((item, i) => {
      const entry = list.rows[item.row];
      const columns = several ? `<select class="fid-select" data-price-tier="${i}" aria-label="价格列">${entry.prices.map((value, at) => (value ? option(String(at), `${priceColumnName(list.columns.prices[at]) || `价格 ${at + 1}`}：${priceShown(list, at, value)}`, String(item.at)) : '')).join('')}</select>` : '';
      return `<tr><td><strong>${esc([entry.name, entry.code].filter(Boolean).join(' '))}</strong>${entry.spec ? ` <small>${esc(entry.spec)}</small>` : ''}${columns}</td>
        <td><input type="number" class="fid-input" min="1" step="1" inputmode="numeric" data-price-qty="${i}" value="${esc(item.qty)}" aria-label="数量"></td>
        <td><input type="number" class="fid-input" min="0" step="any" inputmode="decimal" data-price-unit="${i}" value="${esc(item.price)}" aria-label="单价"></td>
        <td id="price-amount-${i}">${esc(priceValid(item) ? priceShown(list, item.at, priceFigure(priceAmount(item))) : '—')}</td>
        <td>${fidButton('删除', 'priceDrop', '', 'slim', fidActionID(String(i)))}</td></tr>`;
    }).join('');
    const subtotalText = Number.isFinite(sum.subtotal) ? fmt(sum.subtotal) : '—';
    const shippingBad = priceShippingShowInvalid();
    const shippingValid = !shippingBad;
    const shippingNum = priceShippingNumber(priceView.shipping);
    const shippingShown = !mixed && shippingValid ? (shippingNum > 0 ? `+${fmt(shippingNum)}` : (priceView.shippingRuleCode ? '免邮 ($0)' : fmt(0))) : '—';

    const cat = rawCatalogSnapshot();
    const regRules = priceShippingRulesForRegion(priceView.region);
    const hasCatRules = Boolean(cat?.available && regRules.length);
    const protRule = cat?.protectionRule && cat.protectionRule.enabled !== false ? cat.protectionRule : null;
    const protFee = protRule && Number.isFinite(sum.subtotal) ? priceCalcProtectionFee(sum.subtotal) : 0;
    const giftEval = priceEvaluateGifts(sum.subtotal, priceView.region);
    const couponPresets = Array.isArray(cat?.couponPresets) ? cat.couponPresets : [];

    const regionBarHtml = hasCatRules
      ? `<div class="price-region-bar">
          <span class="price-adjust-label">收件地区与物流</span>
          <div class="price-region-tabs" role="group" aria-label="收件地区">
            <button type="button" class="price-region-tab${priceView.region === 'US' ? ' active' : ''}" data-action="priceRegion" data-id="US">US 美国本土</button>
            <button type="button" class="price-region-tab${priceView.region === 'PR' ? ' active' : ''}" data-action="priceRegion" data-id="PR">PR 波多黎各</button>
          </div>
          <select class="fid-select price-ship-rule-select" id="price-shipping-rule" aria-label="运费渠道" title="${esc((regRules.find(r => String(r.code || r.id || '') === priceView.shippingRuleCode)?.label) || '')}" ${mixed ? 'disabled' : ''}>
            ${regRules.map(r => option(String(r.code || r.id || ''), r.label || r.name || r.code, priceView.shippingRuleCode)).join('')}
            ${option('', '手动输入 / 不套用规则', priceView.shippingRuleCode)}
          </select>
        </div>`
      : '';

    const protRowHtml = protRule && !mixed
      ? `<div class="price-adjust-row is-protection">
          <label class="price-prot-check-wrap">
            <input type="checkbox" id="price-protection-check" ${priceView.protectionOn ? 'checked' : ''}>
            <span class="price-adjust-label">${esc(protRule.label || 'Shipping & Customs Protection')}</span>
            <span class="price-adjust-hint" id="price-prot-hint">按商品小计自动匹配 4 档阶梯（当前 ${esc(fmt(protFee))}）</span>
          </label>
          <span class="price-adjust-val${priceView.protectionOn && protFee > 0 ? ' is-shipping-pos' : ''}" id="price-prot-shown">${esc(priceView.protectionOn ? `+${fmt(protFee)}` : fmt(0))}</span>
        </div>`
      : '';

    const giftHtml = (() => {
      if (mixed || (!giftEval.unlocked.length && !giftEval.next)) return '';
      const unlockedText = giftEval.unlocked.map(g => g.label || `${g.giftSku} ×${g.giftQty || 1}`).join('；');
      const nextText = giftEval.next ? `再凑 ${fmt(giftEval.gap)} 可解锁：${giftEval.next.label || giftEval.next.giftSku}` : '';
      return `<div class="price-gift-banner${giftEval.unlocked.length ? ' is-unlocked' : ''}" id="price-gift-banner">
        <div class="price-gift-main">
          ${giftEval.unlocked.length ? `<strong>已达满赠：</strong><span>${esc(unlockedText)}</span>` : `<strong>满赠提示：</strong><span>${esc(nextText)}</span>`}
          ${giftEval.unlocked.length && nextText ? `<small>${esc(nextText)}</small>` : ''}
        </div>
        ${giftEval.unlocked.length ? `<label class="price-gift-opt"><input type="checkbox" id="price-gift-include" ${priceView.includeGifts ? 'checked' : ''}><span>附带满赠说明</span></label>` : ''}
      </div>`;
    })();

    const presetChipsHtml = couponPresets.length && !mixed
      ? `<div class="price-preset-coupons">
          <span class="price-preset-label">独立站公开券：</span>
          ${couponPresets.map((cp, idx) => {
            const desc = cp.type === 'percent' ? `${cp.value}% off` : `-$${cp.value}`;
            const minNote = Number(cp.minSubtotal) > 0 ? ` 满$${Number(cp.minSubtotal).toFixed(0)}` : '';
            return `<button type="button" class="price-preset-chip" data-action="priceCouponPreset" data-id="${idx}" title="${esc(cp.label || cp.code)}">+ ${esc(cp.code)} (${esc(desc + minNote)})</button>`;
          }).join('')}
        </div>`
      : '';

    const couponRows = priceView.coupons.map((c, i) => {
      const cBad = priceCouponShowInvalid(c);
      const cAmt = Number.isFinite(sum.subtotal) ? priceCouponAmount(c, sum.subtotal) : NaN;
      const cShown = !mixed && Number.isFinite(cAmt) ? (cAmt > 0 ? `-${fmt(cAmt)}` : fmt(0)) : '—';
      const badClass = cBad ? ' is-invalid' : '';
      return `<div class="price-coupon-row" data-price-coupon-row="${i}">
        <input type="text" class="fid-input price-coupon-name" data-price-coupon-name="${i}" maxlength="40" placeholder="券名/码（选填，如 VIPFIRST10）" value="${esc(c.name)}" aria-label="优惠券名称" ${mixed ? 'disabled' : ''}>
        <select class="fid-select price-coupon-mode" data-price-coupon-mode="${i}" aria-label="优惠方式" ${mixed ? 'disabled' : ''}>
          ${option('amount', '立减金额', c.mode)}${option('percent', '折扣 (%)', c.mode)}
        </select>
        <input type="number" class="fid-input price-coupon-val${badClass}" min="0" ${c.mode === 'percent' ? 'max="100"' : ''} step="any" inputmode="decimal" data-price-coupon-val="${i}" placeholder="${c.mode === 'percent' ? '折扣 %（如 10）' : '填写优惠额度'}" value="${esc(c.value)}" aria-label="优惠额度"${cBad ? ' aria-invalid="true"' : ''} ${mixed ? 'disabled' : ''}>
        <span class="price-adjust-val is-discount" id="price-coupon-shown-${i}">${esc(cShown)}</span>
        ${fidButton('删除', 'priceCouponDrop', '', 'slim', fidActionID(String(i)))}
      </div>`;
    }).join('');

    const breakdownParts = [];
    if (sum.valid && sum.hasAdjust) {
      breakdownParts.push(`小计 ${fmt(sum.subtotal)}`);
      if (sum.shipping > 0) breakdownParts.push(`运费 +${fmt(sum.shipping)}`);
      else if (priceView.shippingRuleCode && sum.shipping === 0) breakdownParts.push('运费 免邮');
      if (sum.protection > 0) breakdownParts.push(`保障 +${fmt(sum.protection)}`);
      if (sum.discount > 0) breakdownParts.push(`优惠 -${fmt(sum.discount)}`);
    }
    const total = priceTotalText(list, items);
    const adjustHTML = `<div class="price-adjust-card">
      ${regionBarHtml}
      <div class="price-adjust-row is-shipping">
        <div class="price-adjust-head"><label class="price-adjust-label" for="price-shipping-input">运费</label><span class="price-adjust-hint">${mixed ? '多币种报价暂不支持运费合计' : (priceView.shippingAuto && priceView.shippingRuleCode ? '已按独立站阶梯自动计算，仍可随时手改' : '选填，留空或填 0 不计入')}</span></div>
        <div class="price-adjust-ctrl">
          <input type="number" class="fid-input price-shipping-input${shippingBad ? ' is-invalid' : ''}" id="price-shipping-input" min="0" step="any" inputmode="decimal" placeholder="0" value="${esc(priceView.shipping)}" aria-label="运费"${shippingBad ? ' aria-invalid="true"' : ''} ${mixed ? 'disabled' : ''}>
          <span class="price-adjust-val${shippingNum > 0 ? ' is-shipping-pos' : ''}" id="price-shipping-shown">${esc(shippingShown)}</span>
        </div>
      </div>
      ${protRowHtml}
      ${giftHtml}
      <div class="price-adjust-coupons">
        <div class="price-adjust-coupons-head">
          <div class="price-adjust-head"><span class="price-adjust-label">优惠券</span><span class="price-adjust-hint">可一键点选独立站公开券，或自定义添加立减/折扣</span></div>
          ${fidButton('+ 添加优惠券', 'priceCouponAdd', '', 'slim', mixed ? 'disabled' : '')}
        </div>
        ${presetChipsHtml}
        ${couponRows ? `<div class="price-coupon-list">${couponRows}</div>` : '<p class="price-coupon-empty">暂无优惠券，可点选上方独立站公开券或点击「+ 添加优惠券」</p>'}
      </div>
      <div class="price-confirm-summary">
        <div class="price-summary-left">
          <span class="price-summary-breakdown" id="price-confirm-breakdown">${esc(breakdownParts.join(' · '))}</span>
          <span class="price-summary-warn" id="price-confirm-clamp" ${sum.clamped ? '' : 'hidden'}>优惠总额已超订单金额，合计按 0 计</span>
        </div>
        <div class="price-summary-total"><span>合计</span><strong id="price-confirm-total">${esc(total)}</strong></div>
      </div>
    </div>`;

    fidDialog('确认报价', `<div class="modal-body price-quote">${items.length
      ? `<div class="fid-table-scroll"><table class="fid-table price-confirm-table"><colgroup><col><col><col><col><col></colgroup><thead><tr><th scope="col">产品</th><th scope="col">数量</th><th scope="col">单价</th><th scope="col">金额</th><th scope="col"><span class="sr-only">删除</span></th></tr></thead><tbody>${rows}</tbody><tfoot><tr><th scope="row" colspan="3">商品小计</th><td id="price-confirm-subtotal">${esc(subtotalText)}</td><td></td></tr></tfoot></table></div>
      ${adjustHTML}
      <p class="price-note">数量、单价、运费、保障费与优惠券均可调整（仅影响本次聊天报价，不会修改独立站价格）；放入消息框后不会自动发送。</p>`
      : '<div class="price-quote-empty"><p>没有选中的产品</p></div>'}</div>`, `${fidButton('返回列表', 'priceBack')}${fidButton('放入消息框', 'priceInsert', '', 'blue', `id="price-confirm-insert" ${ready ? '' : 'disabled'}`)}${fidButton('取 消', 'close')}`, true);
    if (focusSelector) $(focusSelector)?.focus();
  }

  function priceConfirmTotals() {
    const list = priceQuoteList(), items = priceView.picked;
    const mixed = priceMixedCurrencies(list, items);
    priceSyncAutoShipping(list, items);
    const sum = priceQuoteSummary(list, items);
    const ready = items.length > 0 && items.every(priceValid) && (mixed || sum.valid);
    const sampleAt = items[0]?.at ?? 0;
    const fmt = n => (Number.isFinite(n) && list ? priceShown(list, sampleAt, priceFigure(n)) : '—');
    items.forEach((item, i) => { const cell = $(`#price-amount-${i}`); if (cell) cell.textContent = priceValid(item) ? priceShown(list, item.at, priceFigure(priceAmount(item))) : '—'; });
    const subCell = $('#price-confirm-subtotal');
    if (subCell) subCell.textContent = Number.isFinite(sum.subtotal) ? fmt(sum.subtotal) : '—';
    const shipInput = $('#price-shipping-input'), shipCell = $('#price-shipping-shown');
    if (shipInput && priceView.shippingAuto && document.activeElement !== shipInput) {
      shipInput.value = priceView.shipping;
    }
    const shipBad = priceShippingShowInvalid(), shipOk = !shipBad, shipNum = priceShippingNumber(priceView.shipping);
    if (shipInput) {
      shipInput.classList.toggle('is-invalid', shipBad);
      if (shipBad) shipInput.setAttribute('aria-invalid', 'true');
      else shipInput.removeAttribute('aria-invalid');
    }
    if (shipCell) {
      shipCell.textContent = !mixed && shipOk ? (shipNum > 0 ? `+${fmt(shipNum)}` : (priceView.shippingRuleCode ? '免邮 ($0)' : fmt(0))) : '—';
      shipCell.classList.toggle('is-shipping-pos', !mixed && shipOk && shipNum > 0);
    }
    const protHint = $('#price-prot-hint'), protShown = $('#price-prot-shown');
    const liveProt = Number.isFinite(sum.subtotal) ? priceCalcProtectionFee(sum.subtotal) : 0;
    if (protHint) protHint.textContent = `按商品小计自动匹配 4 档阶梯（当前 ${fmt(liveProt)}）`;
    if (protShown) {
      protShown.textContent = priceView.protectionOn ? `+${fmt(liveProt)}` : fmt(0);
      protShown.classList.toggle('is-shipping-pos', priceView.protectionOn && liveProt > 0);
    }
    const giftBanner = $('#price-gift-banner');
    if (giftBanner && !mixed) {
      const ge = priceEvaluateGifts(sum.subtotal, priceView.region);
      giftBanner.classList.toggle('is-unlocked', ge.unlocked.length > 0);
      const mainEl = giftBanner.querySelector('.price-gift-main');
      if (mainEl) {
        const uTxt = ge.unlocked.map(g => g.label || `${g.giftSku} ×${g.giftQty || 1}`).join('；');
        const nTxt = ge.next ? `再凑 ${fmt(ge.gap)} 可解锁：${ge.next.label || ge.next.giftSku}` : '';
        mainEl.innerHTML = (ge.unlocked.length ? `<strong>已达满赠：</strong><span>${esc(uTxt)}</span>` : `<strong>满赠提示：</strong><span>${esc(nTxt)}</span>`)
          + (ge.unlocked.length && nTxt ? `<small>${esc(nTxt)}</small>` : '');
      }
    }
    priceView.coupons.forEach((c, i) => {
      const valInput = $(`[data-price-coupon-val="${i}"]`), cell = $(`#price-coupon-shown-${i}`);
      const cBad = priceCouponShowInvalid(c);
      if (valInput) {
        valInput.classList.toggle('is-invalid', cBad);
        if (cBad) valInput.setAttribute('aria-invalid', 'true');
        else valInput.removeAttribute('aria-invalid');
      }
      const amt = Number.isFinite(sum.subtotal) ? priceCouponAmount(c, sum.subtotal) : NaN;
      if (cell) cell.textContent = !mixed && Number.isFinite(amt) ? (amt > 0 ? `-${fmt(amt)}` : fmt(0)) : '—';
    });
    const breakdown = $('#price-confirm-breakdown');
    if (breakdown) {
      const parts = [];
      if (sum.valid && sum.hasAdjust) {
        parts.push(`小计 ${fmt(sum.subtotal)}`);
        if (sum.shipping > 0) parts.push(`运费 +${fmt(sum.shipping)}`);
        else if (priceView.shippingRuleCode && sum.shipping === 0) parts.push('运费 免邮');
        if (sum.protection > 0) parts.push(`保障 +${fmt(sum.protection)}`);
        if (sum.discount > 0) parts.push(`优惠 -${fmt(sum.discount)}`);
      }
      breakdown.textContent = parts.join(' · ');
    }
    const clampWarn = $('#price-confirm-clamp');
    if (clampWarn) clampWarn.hidden = !sum.clamped;
    const total = $('#price-confirm-total');
    if (total) total.textContent = priceTotalText(list, items);
    const button = $('#price-confirm-insert');
    if (button) button.disabled = !ready;
  }

  Object.assign(fidActions, {
    priceSyncCatalog: async () => {
      if (priceView.syncing) return;
      priceView.syncing = true;
      if ($('#dialog')?.open && $('#price-quote-rows')) priceQuoteShow();
      else if (ui.view === 'prices') render();
      try {
        const res = await window.WA_SITE?.refreshCatalog?.(true);
        if (res?.degraded) {
          toast(`独立站同步暂不可用，已保留缓存快照（${res.error || '请稍后重试'}）。`);
        } else if (res?.available) {
          toast(`独立站报价快照已同步：共 ${res.itemCount || res.items?.length || 0} 个在售商品。`);
        } else {
          toast('未能拉取到独立站报价快照，请稍后重试。');
        }
      } finally {
        priceView.syncing = false;
        if ($('#dialog')?.open && $('#price-quote-rows')) {
          priceView.quoteList = activeQuoteList();
          priceQuoteShow();
        } else if (ui.view === 'prices') {
          render();
        }
      }
    },
    priceCategory: catName => {
      priceView.category = catName || 'all';
      ui.pages.prices = 0;
      render();
    },
    priceClear: () => { if (priceList()) fidConfirm('彻底删除旧手工表', '将清除历史上在本子站手工上传的旧价格表及记录（不影响独立站实时报价快照）。确认彻底删除？', 'priceClearDo'); },
    priceClearDo: async () => {
      close();
      if (!(await window.WA_SITE.purge('priceList'))) return toast('价格表没有删除：暂时无法连接服务器，请稍后重试。');
      Object.assign(priceView, { query: '' });
      render();
      toast('旧手工价格表已彻底删除。');
    },
    priceQuote: priceQuoteOpen,
    priceOpenPage: () => { close(); navigate('prices'); },
    priceConfirm: () => { if (priceView.picked.length) priceConfirmOpen(); },
    priceBack: priceQuoteShow,
    priceRegion: reg => {
      if (reg !== 'US' && reg !== 'PR') return;
      if (priceView.region === reg) return;
      priceView.region = reg;
      const rules = priceShippingRulesForRegion(reg);
      const def = rules.find(r => r.isDefault || r.default) || rules[0] || null;
      priceView.shippingRuleCode = def ? String(def.code || def.id || '') : '';
      priceView.shippingAuto = Boolean(def);
      priceConfirmOpen();
    },
    priceDrop: id => {
      priceView.picked.splice(Number(id), 1);
      priceConfirmOpen();
    },
    priceCouponAdd: () => {
      priceView.coupons.push({ name: '', mode: 'amount', value: '', badInput: false });
      priceConfirmOpen(`[data-price-coupon-name="${priceView.coupons.length - 1}"]`);
    },
    priceCouponPreset: idxStr => {
      const presets = Array.isArray(rawCatalogSnapshot()?.couponPresets) ? rawCatalogSnapshot().couponPresets : [];
      const cp = presets[Number(idxStr)];
      if (!cp) return;
      const exists = priceView.coupons.some(x => String(x.name || '').trim().toUpperCase() === String(cp.code || '').toUpperCase());
      if (exists) return toast(`已添加优惠券 ${cp.code}`);
      const sub = priceSubtotalNumber(priceQuoteList(), priceView.picked);
      if (Number(cp.minSubtotal) > 0 && Number.isFinite(sub) && sub < Number(cp.minSubtotal)) {
        toast(`${cp.code} 需满 $${Number(cp.minSubtotal).toFixed(0)}，当前小计 $${priceFigure(sub)}（仍已加入供参考）`);
      }
      priceView.coupons.push({
        name: String(cp.code || ''),
        mode: cp.type === 'percent' ? 'percent' : 'amount',
        value: String(cp.value ?? ''),
        badInput: false,
      });
      priceConfirmOpen();
    },
    priceCouponDrop: id => {
      priceView.coupons.splice(Number(id), 1);
      priceConfirmOpen();
    },
    // Puts one line per product, optional shipping/protection/coupons/free-gift note, and total into #composer-text (never sends).
    priceInsert: () => {
      const list = priceQuoteList(), box = $('#composer-text'), items = priceView.picked;
      const mixed = priceMixedCurrencies(list, items);
      const sum = priceQuoteSummary(list, items);
      if (!list || !box || !items.length || !items.every(item => priceValid(item) && list.rows[item.row]?.prices[item.at])) return;
      if (!mixed && !sum.valid) return;
      const lines = items.map(item => `${priceLine(list, list.rows[item.row], item.at, priceUnitFigure(Number(item.price)))} x ${Number(item.qty)} = ${priceShown(list, item.at, priceFigure(priceAmount(item)))}`);
      const total = priceTotalText(list, items);
      if (sum.valid && sum.hasAdjust) {
        const fmt = n => priceShown(list, items[0].at, priceFigure(n));
        lines.push(`Subtotal: ${fmt(sum.subtotal)}`);
        const shipRule = priceActiveShippingRule();
        if (sum.shipping > 0) {
          lines.push(shipRule?.label ? `Shipping (${shipRule.label}): ${fmt(sum.shipping)}` : `Shipping: ${fmt(sum.shipping)}`);
        } else if (shipRule) {
          lines.push(`Shipping (${shipRule.label || shipRule.code}): FREE (${fmt(0)})`);
        }
        if (sum.protection > 0) {
          const protLabel = rawCatalogSnapshot()?.protectionRule?.label || 'Shipping & Customs Protection';
          lines.push(`${protLabel}: ${fmt(sum.protection)}`);
        }
        for (const cp of sum.coupons) {
          if (!(cp.amount > 0)) continue;
          const tag = String(cp.name || '').trim();
          const pct = cp.mode === 'percent' ? `${priceUnitFigure(Number(cp.value))}% off` : '';
          const detail = [tag, pct].filter(Boolean).join(', ');
          lines.push(`${detail ? `Coupon (${detail})` : 'Coupon'}: -${fmt(cp.amount)}`);
        }
      }
      if (priceView.includeGifts && sum.valid) {
        const ge = priceEvaluateGifts(sum.subtotal, priceView.region);
        if (ge.unlocked.length) {
          const giftNames = ge.unlocked.map(g => (Array.isArray(g.giftSkus) && g.giftSkus.length > 1 ? `${g.giftSkus.join(' or ')} x${g.giftQty || 1}` : `${g.giftSku} x${g.giftQty || 1}`)).join(', ');
          lines.push(`Free Gift Included: ${giftNames}`);
        }
      }
      if (total !== '—') lines.push(`Total: ${total}`);
      close();
      Object.assign(priceView, { picked: [], shipping: '', shippingBadInput: false, shippingRuleCode: '', shippingAuto: true, protectionOn: false, includeGifts: false, coupons: [], quoteList: null });
      const before = box.value.replace(/\s+$/, '');
      box.value = (before ? before + '\n' : '') + lines.join('\n');
      box.dispatchEvent(new Event('input', { bubbles: true }));
      box.focus();
      box.setSelectionRange(box.value.length, box.value.length);
    },
    priceMatchExpand: id => {
      if (!id) return;
      if (priceMatchExpanded.has(id)) priceMatchExpanded.delete(id);
      else priceMatchExpanded.add(id);
      if (typeof openwaRefresh === 'function') openwaRefresh();
      else render();
    },
  });

  document.addEventListener('input', event => {
    const input = event.target;
    if (input.id === 'price-search') {
      priceView.query = input.value;
      ui.pages.prices = 0;
      priceRefreshTable();
    } else if (input.id === 'price-quote-search') {
      priceView.quote = input.value;
      const rows = $('#price-quote-rows');
      rows.innerHTML = priceQuoteRows();
      paintIcons(rows);
    } else if (input.dataset.priceQty !== undefined || input.dataset.priceUnit !== undefined) {
      const item = priceView.picked[Number(input.dataset.priceQty ?? input.dataset.priceUnit)];
      if (!item) return;
      item[input.dataset.priceQty !== undefined ? 'qty' : 'price'] = input.value.trim();
      priceConfirmTotals();
    } else if (input.id === 'price-shipping-input') {
      priceView.shippingAuto = false;
      priceView.shippingBadInput = Boolean(input.validity?.badInput);
      priceView.shipping = input.value.trim();
      priceConfirmTotals();
    } else if (input.dataset.priceCouponName !== undefined) {
      const c = priceView.coupons[Number(input.dataset.priceCouponName)];
      if (!c) return;
      c.name = input.value;
    } else if (input.dataset.priceCouponVal !== undefined) {
      const c = priceView.coupons[Number(input.dataset.priceCouponVal)];
      if (!c) return;
      c.badInput = Boolean(input.validity?.badInput);
      c.value = input.value.trim();
      priceConfirmTotals();
    }
  });

  document.addEventListener('change', event => {
    const input = event.target, list = priceQuoteList();
    if (input.id === 'price-shipping-rule') {
      priceView.shippingRuleCode = input.value;
      priceView.shippingAuto = Boolean(input.value);
      if (!input.value) {
        priceView.shipping = '';
        priceView.shippingBadInput = false;
      }
      priceConfirmOpen();
    } else if (input.id === 'price-protection-check') {
      priceView.protectionOn = Boolean(input.checked);
      priceConfirmTotals();
    } else if (input.id === 'price-gift-include') {
      priceView.includeGifts = Boolean(input.checked);
    } else if (input.dataset?.pricePick !== undefined) {
      const row = Number(input.dataset.pricePick), entry = list?.rows[row], at = entry ? entry.prices.findIndex(Boolean) : -1;
      priceView.picked = priceView.picked.filter(item => item.row !== row);
      if (input.checked && at >= 0) priceView.picked.push({ row, at, qty: '1', price: priceUnitFigure(priceNumber(entry.prices[at])) });
      priceQuoteCount();
    } else if (input.dataset?.priceTier !== undefined) {
      const item = priceView.picked[Number(input.dataset.priceTier)], at = Number(input.value), value = item && list?.rows[item.row]?.prices[at];
      if (!value) return;
      Object.assign(item, { at, price: priceUnitFigure(priceNumber(value)) });
      priceConfirmOpen();
    } else if (input.dataset?.priceCouponMode !== undefined) {
      const idx = Number(input.dataset.priceCouponMode), c = priceView.coupons[idx];
      if (!c) return;
      c.mode = input.value === 'percent' ? 'percent' : 'amount';
      const valInput = $(`[data-price-coupon-val="${idx}"]`);
      if (valInput) {
        valInput.placeholder = c.mode === 'percent' ? '折扣 %（如 10）' : '填写优惠额度';
        if (c.mode === 'percent') valInput.setAttribute('max', '100');
        else valInput.removeAttribute('max');
      }
      priceConfirmTotals();
    }
  });

  document.addEventListener('toggle', event => {
    if (event.target?.matches?.('[data-price-rules-strip]')) {
      priceView.rulesOpen = Boolean(event.target.open);
    }
  }, true);

  document.addEventListener('error', event => {
    const img = event.target;
    if (img?.tagName === 'IMG' && img.classList?.contains('price-thumb-img')) {
      const ph = document.createElement('span');
      ph.className = 'price-thumb-ph';
      ph.setAttribute('aria-hidden', 'true');
      ph.textContent = img.dataset.thumbCode || 'SKU';
      img.replaceWith(ph);
    }
  }, true);
