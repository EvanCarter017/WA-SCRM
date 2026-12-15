  // ============================================================================
  // The price list (plan 037). A person uploads an Excel or CSV file on the page "价格表"; the file is read in the
  // browser (pricefile.js) and its products replace the list. In a conversation the button "报价" beside the
  // message box finds products; the products ticked there are checked in a confirm window — quantity, unit price,
  // amount and total — and go into the message box together (plans 078, 080). Nothing here sends a message, suggests
  // a product by itself or calls a server; a price is shown as the file gives it, with the sign of the currency
  // chosen for the list when it was uploaded (plans 059, 078).
  // ============================================================================
  const PRICE_MESSAGES = {
    'too-large': '文件超过 5 MB，无法作为价格表。',
    'too-long': '价格表的内容过多，请精简后再上传。',
    'too-many-rows': '价格表的行数过多，请拆分或精简后再上传。',
    'old-excel': '这是旧版 Excel（.xls）文件。请在 Excel 中另存为 .xlsx 或 CSV 后再上传。',
    unreadable: '无法读取这个文件。请上传 Excel（.xlsx）或 CSV 文件。',
    'no-table': '文件里没有找到表格：需要一行表头和至少一行产品。',
    'no-prices': '文件里没有找到价格列：价格一列的内容应为数字。',
  };
  const PRICE_QUOTE_ROWS = 50;
  const PRICE_MATCH_VISIBLE = 3;
  const priceMatchExpanded = new Set();
  const priceView = { query: '', quote: '', pending: null, picked: [], shipping: '', shippingBadInput: false, coupons: [], source: 'shared', quoteList: null };
  ui.pageSizes.prices ||= 20;

  // Personal override of this sub-site, and universal team price list published on master (personal overrides shared).
  const priceValidList = list => (list && Array.isArray(list.rows) && Array.isArray(list.columns?.prices) ? list : null);
  function priceList() {
    return priceValidList(data.priceList);
  }
  function sharedPriceList() {
    return priceValidList(window.WA_SITE?.shared?.priceList);
  }
  function effectivePriceList() {
    return priceList() || sharedPriceList() || null;
  }
  function activeQuoteList() {
    const shared = sharedPriceList(), mine = priceList();
    if (priceView.source === 'personal' && mine) return mine;
    if (priceView.source === 'shared' && shared) return shared;
    return mine || shared || null;
  }
  // Snapshot of the list currently displayed in an open quote dialog so background refreshes never shift row indexes.
  function priceQuoteList() {
    return priceValidList(priceView.quoteList) || activeQuoteList();
  }
  // Letters and digits only, in lower case: "PRD-A 01" is found by "prda01".
  const priceFold = value => String(value ?? '').toLowerCase().replace(/[\s\-_./]+/g, '');
  // The products that carry every word of the query in their code, name or specification; those whose code
  // starts with the query come first.
  function priceMatches(query, list = priceList()) {
    if (!list) return [];
    const words = String(query || '').trim().split(/\s+/).map(priceFold).filter(Boolean);
    if (!words.length) return list.rows;
    const whole = words.join('');
    const found = list.rows.filter(entry => {
      const hay = [entry.code, entry.name, entry.spec].map(priceFold).join(' ');
      return words.every(word => hay.includes(word));
    });
    return [...found.filter(entry => priceFold(entry.code).startsWith(whole)), ...found.filter(entry => !priceFold(entry.code).startsWith(whole))];
  }
  // The currency a price column's header names: "Price ($)" gives "$40", "USD" gives "USD 40", none gives "40".
  // A price that carries its own sign in the file ("$40") stays as it is.
  const PRICE_CURRENCY = /US\$|HK\$|[$€£¥₹₽₩₫฿]|\b(?:USD|EUR|GBP|CNY|RMB|HKD|JPY|AUD|CAD|SGD|MXN|BRL|INR|AED|SAR)\b/i;
  const PRICE_CURRENCY_WORDS = [[/美元|美金/, '$'], [/欧元/, '€'], [/英镑/, '£'], [/人民币/, '¥']];
  function priceMoney(label, value) {
    const sign = PRICE_CURRENCY.exec(label || '')?.[0] || PRICE_CURRENCY_WORDS.find(([word]) => word.test(label || ''))?.[1] || '';
    return !sign || /[$€£¥]/.test(value) ? value : /^[A-Za-z]{3}$/.test(sign) ? `${sign.toUpperCase()} ${value}` : sign + value;
  }
  // What a price column is called once the currency is taken out of its header: "100+ ($)" is "100+".
  const priceColumnName = label => String(label || '').replace(PRICE_CURRENCY, '').replace(/[（(]\s*[）)]/g, '').replace(/\s+/g, ' ').trim();
  // The currency of the whole list, chosen in the confirm dialog of an upload (plan 059): one of these codes, or ''
  // for none. The choice starts on the currency the price columns' headers name. A list saved before the choice
  // existed has no currency and shows every price in the currency its own column's header names, as before.
  const PRICE_CURRENCIES = [['USD', '美元'], ['EUR', '欧元'], ['CNY', '人民币'], ['GBP', '英镑'], ['HKD', '港币'], ['JPY', '日元'], ['AUD', '澳元'], ['CAD', '加元'], ['SGD', '新加坡元'], ['MXN', '墨西哥比索'], ['BRL', '巴西雷亚尔'], ['INR', '印度卢比'], ['AED', '阿联酋迪拉姆'], ['SAR', '沙特里亚尔'], ['RUB', '俄罗斯卢布'], ['KRW', '韩元'], ['VND', '越南盾'], ['THB', '泰铢']];
  const PRICE_SIGN_CODES = { 'US$': 'USD', 'HK$': 'HKD', $: 'USD', '€': 'EUR', '£': 'GBP', '¥': 'CNY', '₹': 'INR', '₽': 'RUB', '₩': 'KRW', '₫': 'VND', '฿': 'THB', RMB: 'CNY' };
  // The sign that stands for the list's currency in front of a price (plan 078): "$40", not "USD 40". The other
  // dollars and the yen have signs of their own, so that "$" always means US dollars; a currency without a common
  // sign (AED, SAR) keeps its code: "AED 40".
  const PRICE_SYMBOLS = { USD: '$', EUR: '€', GBP: '£', CNY: '¥', JPY: 'JP¥', HKD: 'HK$', AUD: 'A$', CAD: 'C$', SGD: 'S$', MXN: 'MX$', BRL: 'R$', INR: '₹', RUB: '₽', KRW: '₩', VND: '₫', THB: '฿' };
  // The currency a header names, as a code: "Price ($)" gives USD, "售价（人民币）" gives CNY, "售价" gives ''.
  function priceHeaderCurrency(label) {
    const sign = PRICE_CURRENCY.exec(label || '')?.[0]?.toUpperCase();
    const word = PRICE_CURRENCY_WORDS.find(([pattern]) => pattern.test(label || ''))?.[1];
    return sign ? PRICE_SIGN_CODES[sign] || sign : PRICE_SIGN_CODES[word] || '';
  }
  const priceCurrencyLabel = code => `${code} ${PRICE_CURRENCIES.find(([known]) => known === code)?.[1] || ''}`.trim();
  // A price as the page shows and quotes it: with the sign of the list's currency ("$40"; plan 078), or with none
  // when none was chosen. A price that carries its own sign in the file ("$40") stays as it is.
  function priceShown(list, at, value) {
    if (list.currency === undefined) return priceMoney(list.columns.prices[at], value);
    return list.currency && !/[$€£¥]/.test(value) ? (PRICE_SYMBOLS[list.currency] || list.currency + ' ') + value : value;
  }
  // A price column's head: as the file names it; once a currency was chosen for the list, without the header's own
  // currency and with the chosen one: "Price ($)" with EUR chosen is "Price（EUR）".
  const priceHead = (list, label, i) => (list.currency === undefined ? label || `价格 ${i + 1}` : `${priceColumnName(label) || `价格 ${i + 1}`}${list.currency ? `（${list.currency}）` : ''}`);
  const priceHeads = list => [list.columns.code || '简称', ...(list.columns.name ? [list.columns.name] : []), ...(list.columns.spec ? [list.columns.spec] : []), ...list.columns.prices.map((label, i) => priceHead(list, label, i))];
  const priceCells = (list, entry) => [entry.code, ...(list.columns.name ? [entry.name] : []), ...(list.columns.spec ? [entry.spec] : []), ...list.columns.prices.map((label, i) => entry.prices[i] || '')];
  // The line of a product, e.g. "Product Alpha PRDA01 (100*10 Units): $40", with the list's price or the unit price
  // given in the confirm window (plan 080). With several price columns the line says which one: "... : $10.5 (100+)".
  function priceLine(list, entry, at, value = entry.prices[at]) {
    const label = list.columns.prices[at] || '';
    const column = list.columns.prices.length > 1 ? priceColumnName(label) : '';
    return `${[entry.name, entry.code].filter(Boolean).join(' ')}${entry.spec ? ` (${entry.spec})` : ''}: ${priceShown(list, at, value)}${column ? ` (${column})` : ''}`;
  }
  // Figures of the confirm window (plan 080): a single price of the file as a number ("1,200.50" is 1200.5; ranges
  // like "$10-20" or notes are NaN so the agent enters the confirmed unit price), unit prices keep up to 6 decimals
  // without trailing zeros ($0.004 stays $0.004), line amounts round cleanly and Total sums the displayed line amounts.
  const PRICE_SINGLE = /^[-+]?(?:US\$|HK\$|[$€£¥₹₽₩₫฿]\s?)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?:\s?(?:US\$|HK\$|[$€£¥₹₽₩₫฿]))?$/;
  const priceNumber = value => {
    const m = PRICE_SINGLE.exec(String(value ?? '').trim());
    if (!m) return NaN;
    return Number(m[1].replace(/,/g, '') + (m[2] ? '.' + m[2] : ''));
  };
  const priceUnitFigure = number => (Number.isFinite(number) ? String(Number(number.toFixed(6))) : '');
  const priceFigure = number => (Number.isFinite(number) ? String(Number(number.toFixed(number > 0 && number < 0.01 ? 4 : 2))) : '');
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
    if (!Number.isFinite(subtotal)) return { valid: false, subtotal: NaN, shipping: NaN, discount: NaN, total: NaN, clamped: false, hasAdjust: false, coupons: [] };
    const shipping = priceShippingNumber(priceView.shipping);
    const coupons = priceView.coupons.map(c => ({ ...c, amount: priceCouponAmount(c, subtotal) }));
    if (!Number.isFinite(shipping) || coupons.some(c => !Number.isFinite(c.amount))) {
      return { valid: false, subtotal, shipping, discount: NaN, total: NaN, clamped: false, hasAdjust: false, coupons };
    }
    const discount = coupons.reduce((acc, c) => acc + Math.round(c.amount * 10000), 0) / 10000;
    const rawTotal = (Math.round(subtotal * 10000) + Math.round(shipping * 10000) - Math.round(discount * 10000)) / 10000;
    const clamped = rawTotal < 0;
    const total = clamped ? 0 : rawTotal;
    const hasAdjust = shipping > 0 || coupons.some(c => c.amount > 0);
    return { valid: true, subtotal, shipping, discount, total, clamped, hasAdjust, coupons };
  };
  const priceTotalText = (list, items) => {
    const sum = priceQuoteSummary(list, items);
    if (!sum.valid) return '—';
    return priceShown(list, items[0].at, priceFigure(sum.total));
  };

  // ---- page: #prices (价格表) ----
  function priceTableHTML() {
    const list = effectivePriceList();
    const found = priceMatches(priceView.query, list);
    const heads = ['序号', ...(list ? priceHeads(list) : ['简称', '名称', '规格', '价格'])].map(esc);
    const rows = paged(found, 'prices').map((entry, i) => `<tr><td>${rowNumber('prices', i)}</td>${priceCells(list, entry).map(cell => `<td>${esc(cell || '—')}</td>`).join('')}</tr>`).join('');
    return fidTable('price-table', heads, rows, list ? '没有匹配的产品' : '还没有价格表。请在主管主站上传全站通用价格表，或在此上传本子站专属价格表。', true, 'FileText') + fidPager(found.length, 'prices', [20, 50, 100]);
  }
  function renderPriceList() {
    const list = priceList(), shared = sharedPriceList(), active = effectivePriceList();
    const sharedNote = list && shared
      ? `<div class="price-shared-banner is-override"><strong>本子站已使用个人价格表覆盖全站通用表</strong><span>当前聊天自动识别产品价格与「报价」默认按本子站个人表生效（共 ${list.rows.length} 项）；彻底删除个人表后将自动恢复全站通用表（${esc(shared.file || '全站通用价格表')} · ${shared.rows.length} 项）。</span></div>`
      : shared
        ? `<div class="price-shared-banner"><strong>当前使用全站通用价格表</strong><span>${esc(shared.file || '全站通用价格表')} · 共 ${shared.rows.length} 个产品${shared.currency ? `（${esc(priceCurrencyLabel(shared.currency))}）` : ''}。全站所有子站自动生效；如需单独调整本子站报价，可在下方上传个人表进行覆盖。</span></div>`
        : '';
    const about = list
      ? `本子站覆盖表：${list.file || '未命名文件'}，共 ${list.rows.length} 个产品${list.currency === undefined ? '' : list.currency ? `，售价币种 ${priceCurrencyLabel(list.currency)}` : '，售价不显示币种'}，${fidDate(list.at)} 由 ${member(list.by)?.name || list.by || '—'} 上传`
      : shared
        ? `当前生效：全站通用表（${shared.rows.length} 个产品，未设置本子站覆盖）`
        : '尚未上传价格表';
    return `<section class="fid-page"><div class="fid-panel price-panel">
      ${fidHead('价格表', '全站通用价格表由主站统一维护并自动覆盖全站子站；如需为本子站单独调整价格，可上传一份 Excel（.xlsx）或 CSV 文件进行覆盖。')}
      ${sharedNote}
      <div class="fid-actions price-toolbar">
        ${fidButton(shared && !list ? '上传覆盖价格表' : '上传价格表', 'priceUpload', 'File', 'blue')}
        <input type="file" id="price-file" accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" hidden>
        <input type="search" class="fid-input" id="price-search" aria-label="搜索价格表" placeholder="搜索简称 / 名称 / 规格" value="${esc(priceView.query)}" ${active ? '' : 'disabled'}>
        ${list ? fidButton('彻底删除价格表', 'priceClear', 'Trash2') : ''}
        <span class="fid-small-note" id="price-about">${esc(about)}</span>
      </div>
      <p class="price-note">文件要求：一张表，第一行为表头；内容为数字的列会被识别为价格（可以有多列），其余各列从左到右依次为产品简称、名称、规格。上传个人表会覆盖当前子站报价，删除个人表后自动恢复全站通用表。</p>
      <div class="fid-table-card" id="price-table-card">${priceTableHTML()}</div>
    </div></section>`;
  }
  function priceRefreshTable() {
    const card = $('#price-table-card');
    if (!card) return;
    card.innerHTML = priceTableHTML();
    paintIcons(card);
  }
  const priceProblem = code => fidDialog('无法使用这个文件', `<div class="modal-body"><p>${esc(PRICE_MESSAGES[code] || PRICE_MESSAGES.unreadable)}</p></div>`, fidButton('知道了', 'close', '', 'blue'));
  // A file was chosen: read it here in the browser and show what was found before anything is replaced.
  async function priceRead(file) {
    if (!file) return;
    if (file.size > window.WA_PRICE_FILE.LIMITS.bytes) return priceProblem('too-large');
    let list;
    try {
      list = await window.WA_PRICE_FILE.read(new Uint8Array(await file.arrayBuffer()));
    } catch (problem) {
      return priceProblem(problem?.code);
    }
    priceView.pending = { file: String(file.name || '').slice(0, 120), columns: list.columns, rows: list.rows };
    const heads = priceHeads(list).map(esc), first = list.rows.slice(0, 5);
    const names = [['简称', list.columns.code], ['名称', list.columns.name], ['规格', list.columns.spec], ['价格', list.columns.prices.join('、')]].filter(([, label]) => label);
    const start = list.columns.prices.map(priceHeaderCurrency).find(Boolean) || '';
    fidDialog('确认价格表', `<div class="modal-body price-preview">
      <p>文件：<strong>${esc(priceView.pending.file)}</strong></p>
      <p>读取到 <strong>${list.rows.length}</strong> 个产品${list.skipped ? `，另有 ${list.skipped} 行没有价格，已略过` : ''}。各列按表头识别为：${names.map(([name, label]) => `${name} = ${esc(label)}`).join('；')}。</p>
      ${fidFormRow('售价币种', `<select class="fid-select" id="price-currency">${option('', '不显示币种', start)}${PRICE_CURRENCIES.map(([code]) => option(code, priceCurrencyLabel(code), start)).join('')}</select><span class="fid-field-help">报价时每个价格前都带上这个币种的符号，例如「$40」；没有通用符号的币种写代码，例如「AED 40」。${start ? '已按表头选好，可以更改。' : ''}</span>`, 'price-currency')}
      <div class="fid-table-scroll"><table class="fid-table price-table"><thead><tr>${heads.map(head => `<th scope="col">${head}</th>`).join('')}</tr></thead><tbody>${first.map(entry => `<tr>${priceCells(list, entry).map(cell => `<td>${esc(cell || '—')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
      <p class="price-note">${list.rows.length > first.length ? `以上为前 ${first.length} 个产品。` : ''}确认后将${priceList() ? '替换当前价格表' : '作为价格表使用'}。</p>
    </div>`, fidButton('确认使用', 'priceUse', '', 'blue') + fidButton('取 消', 'close'), true);
  }

  // ---- conversation: the button "报价", its dialog, and inline bubble quote match box ----
  // Called by the message box (see build-fidelity.cjs); a function declaration, so it exists from the start.
  function priceQuoteButton() {
    return `<button type="button" class="price-quote-button" data-action="priceQuote" aria-label="报价" title="从价格表选择产品，把价格放入消息框">${icon('ListOrdered')}<span>报价</span></button>`;
  }
  // Sub-site personal price list overrides the universal team price list when uploaded.
  function priceMatchSources() {
    const mine = priceList(), shared = sharedPriceList();
    if (mine) return [{ src: 'personal', list: mine }];
    if (shared) return [{ src: 'shared', list: shared }];
    return [];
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
  // Renders a compact quote card beside both inbound and outbound bubbles when message text matches catalog items.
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
    if (!list) return `<div class="price-quote-empty"><p>还没有价格表。</p>${fidButton('去上传价格表', 'priceOpenPage', 'File', 'blue')}</div>`;
    const found = priceMatches(priceView.quote, list);
    if (!found.length) return '<div class="price-quote-empty"><p>没有匹配的产品</p></div>';
    const several = list.columns.prices.length > 1;
    const rows = found.slice(0, PRICE_QUOTE_ROWS).map(entry => {
      // A box on the left ticks the product (plan 080); its prices are shown, and chosen in the confirm window.
      const row = list.rows.indexOf(entry), picked = priceView.picked.some(item => item.row === row);
      const prices = entry.prices.map((value, at) => (value ? `<span>${several && priceColumnName(list.columns.prices[at]) ? `<small>${esc(priceColumnName(list.columns.prices[at]))}</small> ` : ''}${esc(priceShown(list, at, value))}</span>` : '')).join('');
      return `<li class="price-quote-row"><label class="price-quote-product"><input type="checkbox" data-price-pick="${row}" ${picked ? 'checked' : ''}><strong>${esc(entry.code)}</strong>${entry.name ? ` <span>${esc(entry.name)}</span>` : ''}${entry.spec ? ` <small>${esc(entry.spec)}</small>` : ''}</label><span class="price-quote-prices">${prices}</span></li>`;
    }).join('');
    const more = found.length - PRICE_QUOTE_ROWS;
    return `<ul class="price-quote-list">${rows}</ul>${more > 0 ? `<p class="price-note">还有 ${more} 个产品未显示，请继续输入以缩小范围。</p>` : ''}`;
  }
  // Says how many products are ticked; 确认 needs at least one.
  function priceQuoteCount() {
    const count = $('#price-quote-count'), button = $('#price-quote-confirm');
    if (count) count.textContent = `已选 ${priceView.picked.length} 项`;
    if (button) button.disabled = !priceView.picked.length;
  }
  // Segmented tabs when both personal override and universal list exist; personal override takes default priority.
  function priceQuoteShow() {
    const shared = sharedPriceList(), mine = priceList(), active = priceQuoteList();
    const isPersonal = priceView.source === 'personal' && Boolean(mine);
    const switcher = shared && mine
      ? `<div class="price-source-tabs" role="tablist" aria-label="价格表来源">
          <button type="button" role="tab" class="price-source-tab${isPersonal ? ' active' : ''}" data-action="priceSource" data-id="personal" aria-selected="${isPersonal}">本子站覆盖表 (${mine.rows.length})</button>
          <button type="button" role="tab" class="price-source-tab${!isPersonal ? ' active' : ''}" data-action="priceSource" data-id="shared" aria-selected="${!isPersonal}">全站通用表 (${shared.rows.length})</button>
        </div>`
      : shared ? `<p class="price-source-tag"><span class="fid-shared-badge">全站通用表</span> ${esc(shared.file || '')}（共 ${shared.rows.length} 个产品）</p>` : '';
    fidDialog('报价', `<div class="modal-body price-quote">
      ${switcher}
      <input type="search" class="fid-input" id="price-quote-search" aria-label="查找产品" placeholder="输入产品简称或名称查找" value="${esc(priceView.quote)}" ${active ? '' : 'disabled'}>
      <p class="price-note">勾选左侧方框选择产品，可以多选；查找其他产品时，已选的保留。点击「确认」后核对数量和单价，再放入消息框，不会自动发送。</p>
      <div id="price-quote-rows">${priceQuoteRows()}</div>
    </div>`, `<span class="fid-small-note" id="price-quote-count">已选 ${priceView.picked.length} 项</span>${fidButton('确认', 'priceConfirm', '', 'blue', `id="price-quote-confirm" ${priceView.picked.length ? '' : 'disabled'}`)}${fidButton('关 闭', 'close')}`, true);
    $('#price-quote-search')?.focus();
  }
  function priceQuoteOpen() {
    if (!selectedCustomer() || !$('#composer-text')) return;
    Object.assign(priceView, { quote: '', picked: [], shipping: '', shippingBadInput: false, coupons: [], source: priceList() ? 'personal' : 'shared' });
    priceView.quoteList = activeQuoteList();
    priceQuoteShow();
    const before = window.WA_SITE?.shared?.version ?? -1;
    window.WA_SITE?.refreshShared?.(true)?.then(() => {
      if ((window.WA_SITE?.shared?.version ?? -1) === before) return;
      if (!$('#dialog')?.open || !$('#price-quote-rows') || priceView.picked.length > 0) return;
      if (priceView.source === 'personal' && priceList()) return;
      const keepSource = priceList() ? 'personal' : 'shared';
      Object.assign(priceView, { picked: [], shipping: '', shippingBadInput: false, coupons: [], source: keepSource });
      priceView.quoteList = activeQuoteList();
      priceQuoteShow();
    });
  }
  window.addEventListener('wa-shared-updated', () => {
    if ($('#dialog')?.open) return;
    if (ui.view === 'inbox') {
      openwaRefresh();
    } else if (['prices', 'ai', 'tags', 'customers', 'followups', 'tag-stats'].includes(ui.view)) {
      render();
    }
  });
  // The confirm window (plan 080): the ticked products in the order ticked, each with its quantity, its unit price
  // — and, when the list has several price columns, the column — its amount, editable shipping, custom coupons, and total.
  function priceConfirmOpen(focusSelector = '') {
    const list = priceQuoteList();
    priceView.picked = priceView.picked.filter(item => list?.rows[item.row]?.prices[item.at]);
    const items = priceView.picked, several = list && list.columns.prices.length > 1;
    const mixed = priceMixedCurrencies(list, items);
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
    const shippingShown = !mixed && shippingValid ? (shippingNum > 0 ? `+${fmt(shippingNum)}` : fmt(0)) : '—';
    const couponRows = priceView.coupons.map((c, i) => {
      const cBad = priceCouponShowInvalid(c);
      const cAmt = Number.isFinite(sum.subtotal) ? priceCouponAmount(c, sum.subtotal) : NaN;
      const cShown = !mixed && Number.isFinite(cAmt) ? (cAmt > 0 ? `-${fmt(cAmt)}` : fmt(0)) : '—';
      const badClass = cBad ? ' is-invalid' : '';
      return `<div class="price-coupon-row" data-price-coupon-row="${i}">
        <input type="text" class="fid-input price-coupon-name" data-price-coupon-name="${i}" maxlength="40" placeholder="券名/码（选填，如 VIP10）" value="${esc(c.name)}" aria-label="优惠券名称" ${mixed ? 'disabled' : ''}>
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
      if (sum.discount > 0) breakdownParts.push(`优惠 -${fmt(sum.discount)}`);
    }
    const total = priceTotalText(list, items);
    const adjustHTML = `<div class="price-adjust-card">
      <div class="price-adjust-row is-shipping">
        <div class="price-adjust-head"><label class="price-adjust-label" for="price-shipping-input">运费</label><span class="price-adjust-hint">${mixed ? '多币种报价暂不支持运费合计' : '选填，留空或填 0 不计入'}</span></div>
        <div class="price-adjust-ctrl">
          <input type="number" class="fid-input price-shipping-input${shippingBad ? ' is-invalid' : ''}" id="price-shipping-input" min="0" step="any" inputmode="decimal" placeholder="0" value="${esc(priceView.shipping)}" aria-label="运费"${shippingBad ? ' aria-invalid="true"' : ''} ${mixed ? 'disabled' : ''}>
          <span class="price-adjust-val${shippingNum > 0 ? ' is-shipping-pos' : ''}" id="price-shipping-shown">${esc(shippingShown)}</span>
        </div>
      </div>
      <div class="price-adjust-coupons">
        <div class="price-adjust-coupons-head">
          <div class="price-adjust-head"><span class="price-adjust-label">优惠券</span><span class="price-adjust-hint">支持自定义添加立减金额或百分比折扣</span></div>
          ${fidButton('+ 添加优惠券', 'priceCouponAdd', '', 'slim', mixed ? 'disabled' : '')}
        </div>
        ${couponRows ? `<div class="price-coupon-list">${couponRows}</div>` : '<p class="price-coupon-empty">暂无优惠券，点击右侧「+ 添加优惠券」添加并填写优惠额度</p>'}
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
      <p class="price-note">数量、单价、运费与优惠券均可编辑，合计实时计算并在生成报价时一并计入。放入消息框后不会自动发送。</p>`
      : '<div class="price-quote-empty"><p>没有选中的产品</p></div>'}</div>`, `${fidButton('返回列表', 'priceBack')}${fidButton('放入消息框', 'priceInsert', '', 'blue', `id="price-confirm-insert" ${ready ? '' : 'disabled'}`)}${fidButton('取 消', 'close')}`, true);
    if (focusSelector) $(focusSelector)?.focus();
  }
  // The amounts, shipping, coupons, total and 放入消息框 follow what is typed in the confirm window.
  function priceConfirmTotals() {
    const list = priceQuoteList(), items = priceView.picked;
    const mixed = priceMixedCurrencies(list, items);
    const sum = priceQuoteSummary(list, items);
    const ready = items.length > 0 && items.every(priceValid) && (mixed || sum.valid);
    const sampleAt = items[0]?.at ?? 0;
    const fmt = n => (Number.isFinite(n) && list ? priceShown(list, sampleAt, priceFigure(n)) : '—');
    items.forEach((item, i) => { const cell = $(`#price-amount-${i}`); if (cell) cell.textContent = priceValid(item) ? priceShown(list, item.at, priceFigure(priceAmount(item))) : '—'; });
    const subCell = $('#price-confirm-subtotal');
    if (subCell) subCell.textContent = Number.isFinite(sum.subtotal) ? fmt(sum.subtotal) : '—';
    const shipInput = $('#price-shipping-input'), shipCell = $('#price-shipping-shown');
    const shipBad = priceShippingShowInvalid(), shipOk = !shipBad, shipNum = priceShippingNumber(priceView.shipping);
    if (shipInput) {
      shipInput.classList.toggle('is-invalid', shipBad);
      if (shipBad) shipInput.setAttribute('aria-invalid', 'true');
      else shipInput.removeAttribute('aria-invalid');
    }
    if (shipCell) {
      shipCell.textContent = !mixed && shipOk ? (shipNum > 0 ? `+${fmt(shipNum)}` : fmt(0)) : '—';
      shipCell.classList.toggle('is-shipping-pos', !mixed && shipOk && shipNum > 0);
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
    priceUpload: () => $('#price-file')?.click(),
    priceUse: () => {
      const pending = priceView.pending;
      if (!pending) return;
      const chosen = $('#price-currency')?.value || '', currency = PRICE_CURRENCIES.some(([code]) => code === chosen) ? chosen : '';
      data.priceList = { file: pending.file, at: new Date().toISOString(), by: ui.persona, currency, columns: pending.columns, rows: pending.rows };
      Object.assign(priceView, { pending: null, query: '' });
      ui.pages.prices = 0;
      persist();
      close();
      render();
      toast(`价格表已更新，共 ${pending.rows.length} 个产品${currency ? `，售价币种 ${currency}` : ''}。`);
    },
    priceClear: () => { if (priceList()) fidConfirm('彻底删除价格表', '价格表会从系统中彻底删除：页面上、服务器保存的数据和保存记录里都不再留下它，无法恢复。删除后，聊天界面的「报价」将没有可选的产品；已经放进消息或草稿里的报价不受影响。确认彻底删除？', 'priceClearDo'); },
    // The server takes the list out with every trace of it (WA_SITE.purge); only then is it gone from the page.
    priceClearDo: async () => {
      close();
      if (!(await window.WA_SITE.purge('priceList'))) return toast('价格表没有删除：暂时无法连接服务器，请稍后重试。');
      Object.assign(priceView, { pending: null, query: '' });
      render();
      toast('价格表已彻底删除，没有留下记录。');
    },
    priceQuote: priceQuoteOpen,
    priceSource: src => {
      if (src !== 'shared' && src !== 'personal') return;
      if (priceView.source === src) return;
      priceView.source = src;
      priceView.picked = [];
      priceView.shipping = '';
      priceView.shippingBadInput = false;
      priceView.coupons = [];
      priceView.quoteList = activeQuoteList();
      priceQuoteShow();
    },
    priceOpenPage: () => { close(); navigate('prices'); },
    priceConfirm: () => { if (priceView.picked.length) priceConfirmOpen(); },
    priceBack: priceQuoteShow,
    priceDrop: id => {
      priceView.picked.splice(Number(id), 1);
      priceConfirmOpen();
    },
    priceCouponAdd: () => {
      priceView.coupons.push({ name: '', mode: 'amount', value: '', badInput: false });
      priceConfirmOpen(`[data-price-coupon-name="${priceView.coupons.length - 1}"]`);
    },
    priceCouponDrop: id => {
      priceView.coupons.splice(Number(id), 1);
      priceConfirmOpen();
    },
    // Puts one line per product — "Product Alpha PRDA01: $40 x 10 = $400" — optional shipping & coupons, and the total
    // at the end of the message box, in the order the products were ticked (plan 080). The message is not sent.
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
        if (sum.shipping > 0) lines.push(`Shipping: ${fmt(sum.shipping)}`);
        for (const cp of sum.coupons) {
          if (!(cp.amount > 0)) continue;
          const tag = String(cp.name || '').trim();
          const pct = cp.mode === 'percent' ? `${priceUnitFigure(Number(cp.value))}% off` : '';
          const detail = [tag, pct].filter(Boolean).join(', ');
          lines.push(`${detail ? `Coupon (${detail})` : 'Coupon'}: -${fmt(cp.amount)}`);
        }
      }
      if (total !== '—') lines.push(`Total: ${total}`);
      close();
      priceView.picked = [];
      priceView.shipping = '';
      priceView.shippingBadInput = false;
      priceView.coupons = [];
      priceView.quoteList = null;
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

  document.addEventListener('change', event => {
    if (event.target.id !== 'price-file') return;
    const file = event.target.files?.[0];
    event.target.value = '';
    priceRead(file);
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
  // A product ticked or unticked in the list (it starts with quantity 1 and the price of its first price column), or
  // another price column chosen for a product in the confirm window (its unit price becomes that column's).
  document.addEventListener('change', event => {
    const input = event.target, list = priceQuoteList();
    if (input.dataset?.pricePick !== undefined) {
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
