// Reads a price list from an .xlsx or .csv file. Standalone: the page loads it as pricefile.js and calls
// window.WA_PRICE_FILE.read(bytes); its tests load the same file in Node. Nothing in a file is run — it is read
// as text and numbers only — and a price is kept exactly as the file gives it.
//
// What a file must look like: one table with a header line. Lines above the header that fill a single cell (a
// title) are passed over. A column whose cells are numbers is a price column — there may be several; the other
// columns are, from the left, the product's code, its name and its specification (a list may do without the last
// two). A name left empty takes the name of the line above, which is how a name that spans several lines of a
// sheet arrives.
//
// read(bytes) resolves to { columns: { code, name, spec, prices: [..] }, rows: [{ code, name, spec, prices }],
// skipped } — columns carry the header texts, '' for a column the list does not have — or rejects with an Error
// whose code is one of: too-large, too-long, old-excel, unreadable, no-table, no-prices, too-many-rows.
(function (root) {
  // A file of at most `bytes`; a part of a workbook unpacks to at most `part`; a list of at most `rows` products
  // whose texts, as they are kept, take at most `text` characters; a cell is cut at `cell` characters.
  const LIMITS = { bytes: 5 * 1024 * 1024, part: 20 * 1024 * 1024, rows: 5000, text: 1000000, cell: 200 };
  const fail = code => Object.assign(new Error(code), { code });
  const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, LIMITS.cell);
  const text = bytes => new TextDecoder('utf-8').decode(bytes).replace(/^﻿/, '');

  // ---- .xlsx: a zip archive of XML parts ----
  // Unpacks one part of the archive. The size an archive states for a part need not be true, so the unpacking
  // itself stops at the limit.
  async function inflate(bytes) {
    const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > LIMITS.part) {
        await reader.cancel().catch(() => {});
        throw fail('unreadable');
      }
      chunks.push(value);
    }
    const plain = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) {
      plain.set(chunk, at);
      at += chunk.length;
    }
    return plain;
  }
  // The parts of the archive by name; a part is read when it is asked for.
  function archive(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let end = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 66000); i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        end = i;
        break;
      }
    }
    if (end < 0) throw fail('unreadable');
    const count = view.getUint16(end + 10, true);
    let at = view.getUint32(end + 16, true);
    const parts = new Map();
    for (let n = 0; n < count; n++) {
      if (at + 46 > bytes.length || view.getUint32(at, true) !== 0x02014b50) throw fail('unreadable');
      const method = view.getUint16(at + 10, true), packed = view.getUint32(at + 20, true), size = view.getUint32(at + 24, true);
      const nameLength = view.getUint16(at + 28, true), extra = view.getUint16(at + 30, true), comment = view.getUint16(at + 32, true);
      const local = view.getUint32(at + 42, true);
      parts.set(text(bytes.subarray(at + 46, at + 46 + nameLength)), { method, packed, size, local });
      at += 46 + nameLength + extra + comment;
    }
    return async name => {
      const part = parts.get(name);
      if (!part) return null;
      if (part.size > LIMITS.part || part.local + 30 > bytes.length || view.getUint32(part.local, true) !== 0x04034b50) throw fail('unreadable');
      const start = part.local + 30 + view.getUint16(part.local + 26, true) + view.getUint16(part.local + 28, true);
      const packed = bytes.subarray(start, start + part.packed);
      if (part.method === 0) return text(packed);
      if (part.method !== 8) throw fail('unreadable');
      return text(await inflate(packed).catch(() => { throw fail('unreadable'); }));
    };
  }
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  const plain = xml => xml.replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, (all, name) =>
    name[0] === '#' ? String.fromCodePoint(name[1] === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1))) : entities[name] ?? all);
  // The texts inside <t> elements of a piece of XML, without phonetic guides.
  const texts = xml => [...xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '').matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map(m => plain(m[1])).join('');
  const column = letters => [...letters].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0) - 1;
  // A number as a sheet stores it: the tail a binary fraction leaves (100.90000000000001) is taken off.
  const number = value => (/^-?\d+\.\d{7,}$/.test(value) || /e/i.test(value) ? String(Number(Number(value).toFixed(6))) : value);

  async function sheetTable(bytes) {
    const part = archive(bytes);
    const book = await part('xl/workbook.xml');
    if (!book) throw fail('unreadable');
    const links = await part('xl/_rels/workbook.xml.rels') || '';
    const targets = new Map([...links.matchAll(/<Relationship\b[^>]*>/g)].map(m => [/\bId="([^"]*)"/.exec(m[0])?.[1], /\bTarget="([^"]*)"/.exec(m[0])?.[1]]));
    const sheets = [...book.matchAll(/<sheet\b[^>]*>/g)].map(m => targets.get(/\br:id="([^"]*)"/.exec(m[0])?.[1])).filter(Boolean)
      .map(target => (target[0] === '/' ? target.slice(1) : 'xl/' + target));
    const shared = [...(await part('xl/sharedStrings.xml') || '').matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map(m => texts(m[1]));
    for (const name of sheets.length ? sheets : ['xl/worksheets/sheet1.xml']) {
      const xml = await part(name);
      if (!xml) continue;
      const table = [];
      for (const row of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
        const cells = [];
        let next = 0;
        for (const cell of row[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
          const ref = /\br="([A-Z]+)\d+"/.exec(cell[1]), kind = /\bt="(\w+)"/.exec(cell[1])?.[1] || 'n';
          const at = ref ? column(ref[1]) : next;
          next = at + 1;
          const value = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(cell[2] || '')?.[1];
          if (kind === 's') cells[at] = shared[Number(value)] ?? '';
          else if (kind === 'inlineStr') cells[at] = texts(cell[2] || '');
          else if (value !== undefined) cells[at] = kind === 'n' ? number(plain(value)) : plain(value);
        }
        if (cells.length) table.push(cells);
        if (table.length > LIMITS.rows + 50) throw fail('too-many-rows');
      }
      if (table.length >= 2) return table;
    }
    throw fail('no-table');
  }

  // ---- .csv: text with one line per row; commas, semicolons or tabs between cells ----
  function csvTable(source) {
    const sample = source.split(/\r?\n/).filter(line => line.trim()).slice(0, 10);
    const marks = [',', ';', '\t'];
    const probe = sample.find(line => marks.some(m => line.split(m).length >= 2)) || sample[0] || '';
    const mark = marks.map(m => [m, probe.split(m).length]).sort((a, b) => b[1] - a[1])[0][0];
    const table = [];
    let row = [], cell = '', quoted = false;
    const endRow = () => {
      row.push(cell);
      cell = '';
      if (row.some(value => value.trim())) table.push(row);
      row = [];
      if (table.length > LIMITS.rows + 50) throw fail('too-many-rows');
    };
    for (let i = 0; i < source.length; i++) {
      const c = source[i];
      if (quoted) {
        if (c === '"' && source[i + 1] === '"') {
          cell += '"';
          i++;
        } else if (c === '"') quoted = false;
        else cell += c;
      } else if (c === '"' && !cell) quoted = true;
      else if (c === mark) {
        row.push(cell);
        cell = '';
      } else if (c === '\n' || c === '\r') {
        if (c === '\r' && source[i + 1] === '\n') i++;
        endRow();
      } else cell += c;
    }
    if (cell || row.length) endRow();
    return table;
  }

  // ---- a table of texts → the price list ----
  // A price as a cell may hold it: digits, with or without commas for the thousands, a fraction, and a currency
  // sign before or after ("$40", "1,200.50", "40 €").
  const NUMBER = /^[-+]?(?:[$€£¥]\s?)?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?(?:\s?[$€£¥])?$/;
  const PRICE_WORD = /price|cost|amount|价|金额|费用|usd|eur|gbp|cny|rmb|hkd|[$¥€£]/i;
  const CODE_WORD = /sku|code|model|item|short|abbr|编号|型号|货号|简称|代码|缩写/i;
  function priceList(table) {
    const rows = table.map(row => Array.from(row, clean));
    const filled = row => row.filter(Boolean).length;
    const head = rows.findIndex(row => filled(row) >= 2);
    if (head < 0) throw fail('no-table');
    const body = rows.slice(head + 1).filter(filled);
    const width = Math.max(...rows.slice(head).map(row => row.length));
    const columns = [];
    for (let i = 0; i < width; i++) {
      const label = rows[head][i] || '', values = body.map(row => row[i] || '').filter(Boolean);
      if (!label && !values.length) continue;
      const numbers = values.length > 0 && values.filter(value => NUMBER.test(value)).length >= values.length * 0.8;
      // The leftmost column and a column called a code are never prices, even when the codes are numbers.
      columns.push({ i, label, price: !CODE_WORD.test(label) && (PRICE_WORD.test(label) ? numbers || !values.length : numbers && columns.length > 0) });
    }
    const words = columns.filter(c => !c.price), prices = columns.filter(c => c.price);
    if (!words.length || !prices.length) throw fail('no-prices');
    const [code, name, spec] = words;
    const list = [];
    let skipped = 0, above = '';
    for (const row of body) {
      const own = name ? row[name.i] || '' : '';
      const entry = { code: row[code.i] || '', name: own || above, spec: spec ? row[spec.i] || '' : '', prices: prices.map(p => row[p.i] || '') };
      if (own) above = own;
      if ((entry.code || entry.name) && entry.prices.some(Boolean)) list.push(entry);
      else skipped += 1;
    }
    if (!list.length) throw fail('no-prices');
    if (list.length > LIMITS.rows) throw fail('too-many-rows');
    if (JSON.stringify(list).length > LIMITS.text) throw fail('too-long');
    return { columns: { code: code.label, name: name ? name.label : '', spec: spec ? spec.label : '', prices: prices.map(p => p.label) }, rows: list, skipped };
  }

  async function read(bytes) {
    if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
    if (bytes.length > LIMITS.bytes) throw fail('too-large');
    if (bytes.length < 4) throw fail('no-table');
    if (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) throw fail('old-excel');
    if (bytes[0] === 0x50 && bytes[1] === 0x4b) return priceList(await sheetTable(bytes));
    if (bytes.includes(0)) throw fail('unreadable');
    return priceList(csvTable(text(bytes)));
  }

  // ---- message → matched products (code, full name, alias or substring + dosage narrowing) ----
  const MATCH_STOP = new Set([
    // English common words & B2B chat noise
    'about', 'actually', 'after', 'again', 'also', 'always', 'another', 'around', 'available', 'back', 'baby', 'been',
    'before', 'being', 'best', 'better', 'between', 'black', 'both', 'bottle', 'bottles', 'brand', 'bring', 'bulk',
    'business', 'call', 'came', 'cannot', 'card', 'care', 'cart', 'case', 'catalog', 'catalogue', 'check', 'china',
    'class', 'clean', 'clear', 'close', 'code', 'codes', 'color', 'colour', 'combo', 'come', 'comes', 'coming',
    'company', 'complex', 'confirm', 'contact', 'continue', 'copy', 'cost', 'costs', 'could', 'count', 'country',
    'cream', 'credit', 'custom', 'customer', 'customers', 'daily', 'date', 'days', 'deal', 'deals', 'december',
    'deliver', 'delivered', 'delivery', 'detail', 'details', 'direct', 'discount', 'does', 'doing', 'dollar', 'dollars',
    'done', 'dont', 'down', 'draft', 'drop', 'each', 'early', 'eating', 'either', 'else', 'email', 'enough', 'even',
    'event', 'ever', 'every', 'everything', 'exact', 'example', 'export', 'extra', 'face', 'factory', 'fast', 'feel',
    'file', 'find', 'fine', 'first', 'five', 'follow', 'following', 'food', 'foot', 'force', 'form', 'forward', 'four',
    'free', 'friday', 'friend', 'from', 'full', 'further', 'gave', 'general', 'getting', 'give', 'given', 'glad',
    'going', 'gold', 'good', 'goods', 'grade', 'great', 'green', 'group', 'guess', 'hair', 'half', 'hand', 'happy',
    'have', 'having', 'head', 'hear', 'heart', 'hello', 'help', 'here', 'high', 'hold', 'home', 'hope', 'hour', 'hours',
    'house', 'however', 'idea', 'image', 'import', 'include', 'including', 'info', 'information', 'inside', 'instead',
    'into', 'introduce', 'invoice', 'item', 'items', 'january', 'july', 'june', 'just', 'keep', 'kind', 'know', 'label',
    'labs', 'last', 'late', 'later', 'least', 'leave', 'left', 'lemon', 'less', 'letter', 'level', 'life', 'light',
    'like', 'limited', 'line', 'link', 'liquid', 'list', 'little', 'live', 'local', 'location', 'long', 'longer',
    'look', 'looking', 'looks', 'lots', 'love', 'lower', 'made', 'mail', 'main', 'make', 'makes', 'making', 'many',
    'march', 'market', 'match', 'maybe', 'mean', 'means', 'mega', 'member', 'message', 'meta', 'micro', 'might', 'mind',
    'mini', 'minimum', 'minute', 'minutes', 'miss', 'mixed', 'model', 'models', 'monday', 'money', 'month', 'months',
    'more', 'morning', 'most', 'much', 'must', 'name', 'names', 'nano', 'near', 'need', 'needed', 'needs', 'never',
    'news', 'next', 'nice', 'night', 'nine', 'none', 'normal', 'note', 'notes', 'nothing', 'notice', 'noticed',
    'november', 'number', 'numbers', 'october', 'offer', 'offers', 'office', 'often', 'okay', 'once', 'ones', 'only',
    'open', 'option', 'options', 'orange', 'order', 'ordered', 'orders', 'original', 'other', 'others', 'ours', 'over',
    'pack', 'package', 'packs', 'page', 'paid', 'part', 'parts', 'pass', 'past', 'payment', 'payments', 'paypal',
    'people', 'peptide', 'peptides', 'percent', 'perfect', 'person', 'phone', 'photo', 'pick', 'picture', 'piece',
    'pieces', 'pink', 'place', 'plan', 'please', 'plus', 'point', 'popular', 'possible', 'post', 'powder', 'power',
    'prefer', 'price', 'prices', 'pricing', 'prime', 'print', 'private', 'problem', 'process', 'product', 'products',
    'promo', 'promotion', 'provide', 'puerto', 'pure', 'purple', 'push', 'quality', 'quantity', 'question', 'questions',
    'quick', 'quickly', 'quite', 'quote', 'quotes', 'rate', 'rates', 'reach', 'read', 'ready', 'real', 'really',
    'reason', 'receipt', 'receive', 'received', 'recent', 'record', 'reply', 'report', 'request', 'rest', 'retail',
    'retain', 'retake', 'return', 'review', 'rico', 'right', 'room', 'round', 'running', 'safe', 'said', 'sale',
    'sales', 'same', 'sample', 'samples', 'saturday', 'save', 'saying', 'says', 'second', 'seeing', 'seem', 'seems',
    'seen', 'select', 'sell', 'seller', 'selling', 'send', 'sending', 'sent', 'september', 'series', 'serum', 'service',
    'seven', 'several', 'share', 'sheet', 'ship', 'shipment', 'shipped', 'shipping', 'shop', 'short', 'should', 'show',
    'showing', 'shown', 'side', 'sign', 'silver', 'similar', 'simple', 'since', 'single', 'site', 'size', 'sizes',
    'skin', 'sleep', 'small', 'smart', 'smooth', 'some', 'someone', 'something', 'sometimes', 'soon', 'sorry', 'sort',
    'sound', 'sounds', 'source', 'spec', 'special', 'specs', 'speed', 'spend', 'square', 'standard', 'star', 'start',
    'started', 'state', 'status', 'stay', 'step', 'still', 'stock', 'stop', 'store', 'strong', 'stuff', 'style',
    'submit', 'such', 'sunday', 'super', 'supply', 'support', 'sure', 'sweet', 'system', 'table', 'take', 'taken',
    'taking', 'talk', 'talking', 'team', 'tech', 'tell', 'telling', 'term', 'terms', 'test', 'testing', 'text', 'than',
    'thank', 'thanks', 'that', 'thats', 'their', 'them', 'then', 'there', 'these', 'they', 'thing', 'things', 'think',
    'thinking', 'third', 'this', 'those', 'though', 'thought', 'three', 'through', 'thursday', 'time', 'times', 'today',
    'together', 'told', 'tomorrow', 'tonight', 'took', 'total', 'touch', 'track', 'tracking', 'trade', 'transfer',
    'trial', 'true', 'trust', 'trying', 'tuesday', 'turn', 'twenty', 'twice', 'type', 'types', 'ultra', 'under',
    'understand', 'unit', 'units', 'until', 'update', 'updated', 'upon', 'used', 'user', 'using', 'usual', 'usually',
    'value', 'version', 'very', 'vial', 'vials', 'video', 'view', 'visit', 'vitamin', 'vitamins', 'voice', 'wait',
    'waiting', 'want', 'wanted', 'wants', 'water', 'ways', 'website', 'wednesday', 'week', 'weeks', 'weight', 'welcome',
    'well', 'went', 'were', 'what', 'whats', 'when', 'where', 'whether', 'which', 'while', 'white', 'whole', 'wholesale',
    'whom', 'whose', 'wide', 'will', 'wish', 'with', 'within', 'without', 'word', 'words', 'work', 'working', 'works',
    'world', 'worry', 'worth', 'would', 'write', 'writing', 'written', 'wrong', 'year', 'years', 'yellow', 'yesterday',
    'your', 'yours', 'yourself', 'zero', 'acetate', 'acid', 'acids', 'amino', 'base', 'blend', 'caps', 'capsule',
    'capsules', 'drop', 'drops', 'solution', 'sterile', 'bacteriostatic', 'cardio', 'muscle', 'energy', 'health',
    'immune', 'recovery', 'growth', 'hormone', 'memory', 'stress', 'anxiety', 'workout', 'fitness', 'training',
    'exercise', 'dosage', 'dosing', 'protocol', 'guide', 'guides', 'syringe', 'needle', 'needles', 'fridge', 'freezer',
    'reconstitute', 'dilute', 'mixing', 'inject', 'injection', 'oral', 'topical', 'tablet', 'tablets', 'warehouse',
    'customs', 'breakfast', 'lunch', 'dinner', 'coffee',
    // Spanish / Portuguese / French common chat words (accent-folded)
    'hola', 'buenos', 'buenas', 'dias', 'tardes', 'noches', 'gracias', 'muchas', 'mucho', 'favor', 'porfavor', 'quiero',
    'quiere', 'quieres', 'necesito', 'necesita', 'cuanto', 'cuanta', 'cuantos', 'cuesta', 'cuestan', 'precio', 'precios',
    'lista', 'para', 'como', 'esta', 'estas', 'este', 'esto', 'estos', 'estoy', 'estan', 'tengo', 'tiene', 'tienes',
    'tienen', 'puedo', 'puede', 'puedes', 'pueden', 'todo', 'todos', 'toda', 'todas', 'nada', 'algo', 'aqui', 'alla',
    'solo', 'bien', 'bueno', 'buena', 'mejor', 'interesa', 'interesado', 'orden', 'pedido', 'pedidos', 'envio', 'envios',
    'pago', 'pagos', 'pagar', 'minimo', 'cantidad', 'producto', 'productos', 'catalogo', 'descuento', 'disponible',
    'disponibles', 'espanol', 'ingles', 'saludos', 'disculpa', 'disculpe', 'moleste', 'tanto', 'pero', 'dejame', 'saber',
    'llegara', 'llegar', 'cuando', 'donde', 'quien', 'cual', 'porque', 'tambien', 'ahora', 'antes', 'despues', 'siempre',
    'nunca', 'claro', 'seguro', 'perfecto', 'feliz', 'navidad', 'contacto', 'contactar', 'mensaje', 'numero', 'telefono',
    'direccion', 'tiempo', 'semana', 'manana', 'tarde', 'noche', 'ayer', 'hacer', 'hace', 'enviar', 'mandar', 'recibir',
    'confirmar', 'verificar', 'espero', 'esperando', 'amigo', 'amiga', 'senor', 'senora', 'gracias', 'obrigado', 'bonjour',
    'merci', 'combien', 'prix',
  ]);
  const MATCH_SOFT_WORDS = new Set([
    'glow', 'vip', 'snap', 'kiss', 'peg', 'ace', 'max', 'pro', 'ice', 'set', 'kit', 'box', 'oil', 'gel', 'pen', 'cap',
    'tab', 'air', 'sun', 'sea', 'sky', 'key', 'tag', 'top', 'one', 'two', 'six', 'ten', 'red', 'raw', 'dry', 'hot',
  ]);
  const MATCH_SHORT_UPPER_BAN = new Set([
    'HI', 'OK', 'NO', 'AM', 'PM', 'US', 'UK', 'EU', 'TO', 'IN', 'ON', 'AT', 'OR', 'IF', 'IS', 'IT', 'MY', 'ME', 'WE',
    'HE', 'GO', 'SO', 'UP', 'DO', 'BE', 'BY', 'AS', 'OF', 'AN', 'TV', 'ID', 'IP', 'WA', 'DM', 'QA', 'HR', 'PR', 'AD',
  ]);
  const MATCH_CJK_STOP = new Set([
    '你好', '您好', '谢谢', '感谢', '价格', '报价', '单价', '总价', '合计', '多少', '多少钱', '产品', '商品', '货品',
    '什么', '怎么', '怎样', '可以', '能够', '没有', '不是', '这个', '那个', '这些', '那些', '需要', '想要', '请问',
    '发货', '运费', '包邮', '物流', '快递', '库存', '现货', '规格', '型号', '简称', '全称', '名称', '优惠', '折扣',
    '订购', '下单', '付款', '支付', '客户', '老板', '朋友', '微信', '电话', '地址', '时间', '今天', '明天', '昨天',
    '现在', '已经', '还是', '但是', '如果', '因为', '所以', '知道', '看到', '收到', '回复', '联系', '安排', '确认',
    '测试', '美元', '美金', '人民币', '欧元', '英镑', '图片', '视频', '语音', '文件', '贴图', '消息', '已撤回',
  ]);
  const MATCH_PLACEHOLDER = /^\[(?:图片|视频|语音|文件|贴图|位置|联系人|消息已撤回)\]$/;
  const MATCH_TIME_BEFORE = /\b(?:at|around|about|before|after|by|until|till|from|since|between|to|a\s+las)\s*$/i;
  const MATCH_TIME_AFTER = /^\s*(?:est|edt|pst|pdt|cst|cdt|mst|mdt|utc|gmt|today|tomorrow|tonight|morning|afternoon|evening|sharp)\b/i;
  const MATCH_NON_DOSAGE_AFTER = /^\s*(?:%|:\d{2}|am\b|pm\b|usd\b|eur\b|gbp\b|cny\b|dollars?\b|bucks?\b|vials?\b|kits?\b|box(?:es)?\b|pcs?\b|pieces?\b|units?\b|bottles?\b|packs?\b|bags?\b|sets?\b|days?\b|weeks?\b|months?\b|years?\b|hours?\b|mins?\b|minutes?\b|元|美元|美金|块|盒|瓶|支|袋|箱|套|天|周|月|年|小时|分钟)/i;
  const MATCH_UNIT_CODE_BEFORE = /(?:\b(?:sku|code|item|model|no\.?|ref)\s*[:#-]?\s*|#)$/i;
  const matchCache = new WeakMap();

  const matchEscape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matchFoldChar = ch => {
    const code = ch.charCodeAt(0);
    if (code >= 0xff01 && code <= 0xff5e) return String.fromCharCode(code - 0xfee0);
    if (code === 0x3000) return ' ';
    if (code >= 0xc0 && code <= 0x24f) {
      const stripped = ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      return stripped.length === 1 ? stripped : ch;
    }
    return ch;
  };
  function matchNormalizeText(input) {
    const nfc = String(input ?? '').normalize('NFC');
    let out = '';
    for (let i = 0; i < nfc.length; i++) out += matchFoldChar(nfc[i]);
    return out
      .replace(/https?:\/\/\S+|www\.\S+/gi, m => ' '.repeat(m.length))
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, m => ' '.repeat(m.length));
  }
  const matchStripParens = value => String(value ?? '').replace(/[（(][^（）()]*[）)]/g, ' ').replace(/\s+/g, ' ').trim();
  const matchParenContents = value => [...String(value ?? '').matchAll(/[（(]([^（）()]{2,80})[）)]/g)].map(m => m[1].trim()).filter(Boolean);
  const matchNormFamily = value => matchStripParens(matchNormalizeText(value)).toLowerCase().replace(/[\s\-_./+]+/g, '');
  const matchIsCjk = value => /[\u4e00-\u9fff]/.test(value);

  function matchSegmentParts(seg) {
    const pieces = seg.match(/[A-Za-z]+|\d+(?:\.\d+)?|[^A-Za-z0-9]+/g) || [seg];
    let pat = '';
    for (let i = 0; i < pieces.length; i++) {
      const cur = pieces[i], prev = pieces[i - 1];
      if (prev && /^[A-Za-z]+$/.test(prev) && /^\d/.test(cur)) pat += '[\\s\\-]?';
      pat += matchEscape(cur);
    }
    return pat;
  }
  function matchBuildCodePattern(code) {
    const trimmed = matchNormalizeText(code).trim();
    if (!trimmed) return null;
    const isCombo = trimmed.includes('/');
    const parts = isCombo ? trimmed.split(/\s*\/\s*/).filter(Boolean) : [trimmed];
    if (!parts.length) return null;
    const built = parts.map(part => {
      const segs = part.split(/[\s\-_.]+/).filter(Boolean);
      return segs.map(matchSegmentParts).join('[\\s\\-_./]*');
    });
    const core = built.join('\\s*[/+&]\\s*');
    const startsAlnum = /^[A-Za-z0-9]/.test(trimmed);
    const endsAlnum = /[A-Za-z0-9]$/.test(trimmed);
    const endsDigit = /\d$/.test(trimmed);
    const open = startsAlnum ? '(?<![A-Za-z0-9])' : '';
    const unitTail = endsDigit ? '(?:mg|mcg|ug|iu|ml)?' : '';
    const close = endsAlnum ? '(?![A-Za-z0-9])' : '';
    return new RegExp(open + core + unitTail + close, 'gi');
  }
  function matchBuildNamePattern(phrase) {
    const trimmed = matchNormalizeText(phrase).trim();
    if (!trimmed || trimmed.length < 2) return null;
    const startsAlnum = /^[A-Za-z0-9]/.test(trimmed);
    const endsAlnum = /[A-Za-z0-9]\+?$/.test(trimmed);
    const open = startsAlnum ? '(?<![A-Za-z0-9])' : '';
    const close = endsAlnum ? '(?![A-Za-z0-9])' : '';
    if (trimmed.includes('+')) {
      const sides = trimmed.split(/\s*\+\s*/).map(s => s.trim()).filter(Boolean);
      if (sides.length >= 2) {
        const sidePats = sides.map(s => matchBuildNameCore(s)).filter(Boolean);
        if (sidePats.length === sides.length) {
          return new RegExp(open + sidePats.join('\\s*(?:\\+|&|\\/)\\s*') + close, 'gi');
        }
      }
    }
    const core = matchBuildNameCore(trimmed);
    if (!core) return null;
    return new RegExp(open + core + close, 'gi');
  }
  function matchBuildNameCore(phrase) {
    const tokens = phrase.split(/[\s\-_./=]+/).filter(Boolean);
    if (!tokens.length) return '';
    let pat = '';
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i], prev = tokens[i - 1];
      if (i > 0) {
        const roman = /^(?:i|ii|iii|iv|v|vi)$/i.test(tok);
        const bothLongAlpha = /^[A-Za-z]{4,}$/.test(prev) && /^[A-Za-z]{4,}$/.test(tok);
        const needSep = roman || bothLongAlpha || /^(?:with|no|without|and|for|of|in)$/i.test(tok) || /^(?:with|no|without|and|for|of|in)$/i.test(prev);
        pat += needSep ? '[\\s\\-_./=]+' : '[\\s\\-_./=]*';
      }
      if (tok.endsWith('+') && tok.length > 1) {
        pat += matchSegmentParts(tok.slice(0, -1)) + '\\+?';
      } else if (tokens.length > 1 && /^[A-Za-z]{5,}s$/i.test(tok)) {
        pat += matchEscape(tok.slice(0, -1)) + 's?';
      } else {
        pat += matchSegmentParts(tok);
      }
    }
    return pat;
  }
  function matchExtractRowDosages(entry) {
    const out = new Set();
    const addNum = (num, unit = '') => {
      const n = String(Number(num));
      if (!n || n === 'NaN') return;
      const u = unit.toLowerCase();
      if (u === 'k') {
        out.add(n + 'k');
        out.add(String(Number(num) * 1000));
      } else {
        out.add(n);
        if (Number(num) >= 1000 && Number(num) % 1000 === 0) out.add(String(Number(num) / 1000) + 'k');
      }
    };
    const spec = matchNormalizeText(entry.spec || '').trim();
    if (spec) {
      const left = spec.split(/[*×x](?=\s*\d)/i)[0].trim();
      const plus = left.match(/^(\d+(?:\.\d+)?)\s*(?:mg|mcg|ug|iu|ml|g)?\s*\+\s*(\d+(?:\.\d+)?)\s*(?:mg|mcg|ug|iu|ml|g)?/i);
      if (plus) {
        out.add(`${Number(plus[1])}+${Number(plus[2])}`);
        addNum(Number(plus[1]) + Number(plus[2]));
      }
      for (const m of left.matchAll(/(\d+(?:\.\d+)?)\s*(mg|mcg|ug|iu|ml|g|k)?(?![A-Za-z0-9])/gi)) {
        if (m[2] || left.indexOf(m[0]) === 0) addNum(m[1], m[2] || '');
      }
    }
    const baseCode = matchStripParens(matchNormalizeText(entry.code || ''));
    const kTail = baseCode.match(/(\d+(?:\.\d+)?)k$/i);
    if (kTail) addNum(kTail[1], 'k');
    else {
      const tail = baseCode.match(/(?:[A-Za-z]|-)(\d+(?:\.\d+)?)$/);
      if (tail) addNum(tail[1]);
    }
    return out;
  }
  function matchExtractNearbyDosages(text, start, end, allowTight) {
    const found = new Set();
    const addVal = (num, unit = '') => {
      const n = String(Number(num));
      if (!n || n === 'NaN') return;
      const u = unit.toLowerCase();
      if (u === 'k') {
        found.add(n + 'k');
        found.add(String(Number(num) * 1000));
      } else {
        found.add(n);
        if (Number(num) >= 1000 && Number(num) % 1000 === 0) found.add(String(Number(num) / 1000) + 'k');
      }
    };
    const after = text.slice(end, end + 42);
    const sep = allowTight ? '(?:\\s*(?:[-:/~_]|\\b(?:de|of|en|in|for|at)\\b)\\s*|\\s*)' : '(?:\\s*(?:[-:/~_]|\\b(?:de|of|en|in|for|at)\\b)\\s*|\\s+)';
    const plusAfter = new RegExp('^' + sep + '(\\d+(?:\\.\\d+)?)\\s*(?:mg|mcg|ug|iu|ml|g)?\\s*\\+\\s*(\\d+(?:\\.\\d+)?)\\s*(?:mg|mcg|ug|iu|ml|g)?(?![A-Za-z0-9])', 'i').exec(after);
    if (plusAfter && !/[$€£¥]/.test(plusAfter[0])) {
      found.add(`${Number(plusAfter[1])}+${Number(plusAfter[2])}`);
      addVal(Number(plusAfter[1]) + Number(plusAfter[2]));
      return found;
    }
    const first = new RegExp('^' + sep + '(\\d+(?:\\.\\d+)?)\\s*(mg|mcg|ug|iu|ml|g|k)?(?![A-Za-z0-9])', 'i').exec(after);
    if (first && !/[$€£¥]/.test(first[0])) {
      const tailAfter = after.slice(first[0].length);
      if (first[2] || !MATCH_NON_DOSAGE_AFTER.test(tailAfter)) {
        addVal(first[1], first[2] || '');
        let rest = tailAfter;
        for (let step = 0; step < 5; step++) {
          const next = /^\s*(?:,|\/|&|\+|\band\b|\bor\b|\by\b|和|、)\s*(\d+(?:\.\d+)?)\s*(mg|mcg|ug|iu|ml|g|k)?(?![A-Za-z0-9])/i.exec(rest);
          if (!next) break;
          const afterNext = rest.slice(next[0].length);
          if (next[2] || !MATCH_NON_DOSAGE_AFTER.test(afterNext)) addVal(next[1], next[2] || '');
          rest = afterNext;
        }
      }
    }
    if (!found.size) {
      const before = text.slice(Math.max(0, start - 34), start);
      const pre = /\b(\d+(?:\.\d+)?)\s*(mg|mcg|ug|iu|ml|g|k)\s*(?:(?:vials?|bottles?|box(?:es)?|kits?|frascos?|cajas?)\s+)?(?:of\s+|de\s+|-\s*)?$/i.exec(before);
      if (pre) addVal(pre[1], pre[2]);
    }
    return found;
  }

  function matchBuildIndex(rows) {
    const cached = matchCache.get(rows);
    if (cached) return cached;
    const codeEntries = [];
    const nameGroupsMap = new Map();
    const codePrefixMap = new Map();
    const segmentMap = new Map();
    const primaryWordMap = new Map();
    const cjkTerms = [];
    const rowMeta = [];

    const pushGroupRow = (map, key, rowObj) => {
      let arr = map.get(key);
      if (!arr) { arr = []; map.set(key, arr); }
      if (!arr.includes(rowObj)) arr.push(rowObj);
    };

    for (let i = 0; i < rows.length; i++) {
      const entry = rows[i];
      if (!entry || !Array.isArray(entry.prices)) continue;
      const at = entry.prices.findIndex(v => String(v ?? '').trim() !== '');
      if (at < 0) continue;
      const code = clean(entry.code), name = clean(entry.name), spec = clean(entry.spec);
      const family = matchNormFamily(name) || matchNormFamily(code) || ('row:' + i);
      const dosages = matchExtractRowDosages(entry);
      const meta = { row: i, at, code, name, spec, price: clean(entry.prices[at]), family, dosages };
      rowMeta.push(meta);

      // 1. Exact code variants (raw code + parenthetical-stripped base code)
      const variants = new Set();
      if (code) variants.add(code);
      const strippedCode = matchStripParens(code);
      if (strippedCode && strippedCode !== code) variants.add(strippedCode);
      for (const variant of variants) {
        const normV = matchNormalizeText(variant).trim();
        if (!normV) continue;
        let kind = 'normal';
        if (/^\d+$/.test(normV)) kind = 'digits';
        else if (/^[A-Za-z]{1,2}$/.test(normV)) kind = 'short-alpha';
        else if (/^(?:[1-9]|1[0-2])(?:am|pm)$/i.test(normV)) kind = 'time-like';
        const regex = matchBuildCodePattern(normV);
        if (regex) codeEntries.push({ meta, raw: normV, len: normV.length, kind, regex });
        // Code alpha-prefix (e.g. KLOW80 -> KLOW, GLOW70 -> GLOW)
        const pref = /^([A-Za-z]{4,})\d+$/.exec(normV);
        if (pref) {
          const key = pref[1].toLowerCase();
          if (!MATCH_STOP.has(key)) pushGroupRow(codePrefixMap, key, meta);
        }
      }

      // 2. Full product names & parenthetical aliases
      if (name) {
        const phrases = new Set();
        const baseName = matchStripParens(name);
        if (baseName) phrases.add(baseName);
        for (const inner of matchParenContents(name)) {
          if (inner.length >= 3) phrases.add(inner);
        }
        // Also capture leading hyphenated-alnum compound (e.g., "CJC-1295" from "CJC-1295 with DAC")
        const leadCompound = /^([A-Za-z0-9]+-[A-Za-z0-9]+)\s+(?:with|no|without)\b/i.exec(baseName);
        if (leadCompound) phrases.add(leadCompound[1]);

        for (const phrase of phrases) {
          const normP = matchNormalizeText(phrase).trim();
          const key = normP.toLowerCase();
          if (!normP || normP.length < 2 || MATCH_STOP.has(key)) continue;
          if (/^\d+$/.test(normP)) continue;
          let g = nameGroupsMap.get(key);
          if (!g) {
            const regex = matchBuildNamePattern(normP);
            if (!regex) continue;
            const isShort = /^[A-Za-z]{2,3}\+?$/.test(normP);
            g = { key, raw: normP, len: normP.length, combo: normP.includes('+'), short: isShort, soft: MATCH_SOFT_WORDS.has(key), regex, rows: [] };
            nameGroupsMap.set(key, g);
          }
          if (!g.rows.includes(meta)) g.rows.push(meta);

          // 3. Distinctive segments & primary words for substring/prefix matching (skip single-part indexing for combos)
          const isComboEntry = g.combo || code.includes('/');
          if (matchIsCjk(normP)) {
            for (const cjk of normP.match(/[\u4e00-\u9fff]{2,}/g) || []) {
              if (!MATCH_CJK_STOP.has(cjk)) cjkTerms.push({ term: cjk, meta });
            }
          }
          if (!isComboEntry) {
            const tokens = normP.split(/[\s\-_./+]+/).filter(Boolean);
            for (const tok of tokens) {
              const low = tok.toLowerCase();
              if (MATCH_STOP.has(low)) continue;
              if (/^[A-Z]{3,}$/.test(tok) && !MATCH_STOP.has(low)) {
                pushGroupRow(segmentMap, low, meta);
              }
              const alphaOnly = /^[A-Za-z]{4,}$/.exec(tok);
              if (alphaOnly && !MATCH_STOP.has(low)) {
                pushGroupRow(primaryWordMap, low, meta);
              }
            }
          }
        }
      }
    }

    codeEntries.sort((a, b) => b.len - a.len);
    const nameGroups = [...nameGroupsMap.values()].sort((a, b) => (b.combo - a.combo) || (b.len - a.len));
    const primaryWords = [...primaryWordMap.entries()];
    const cjkMap = new Map();
    for (const item of cjkTerms) pushGroupRow(cjkMap, item.term, item.meta);
    const cjkEntries = [...cjkMap.entries()].sort((a, b) => b[0].length - a[0].length);
    const cjkSubMap = new Map();
    for (const [term, termRows] of cjkEntries) {
      if (term.length < 3) continue;
      for (let len = term.length - 1; len >= 2; len--) {
        const pref = term.slice(0, len);
        if (!MATCH_CJK_STOP.has(pref) && !cjkMap.has(pref)) {
          for (const r of termRows) pushGroupRow(cjkSubMap, pref, r);
        }
      }
      for (let len = term.length - 1; len >= 3; len--) {
        const suf = term.slice(term.length - len);
        if (!MATCH_CJK_STOP.has(suf) && !cjkMap.has(suf)) {
          for (const r of termRows) pushGroupRow(cjkSubMap, suf, r);
        }
      }
    }
    const cjkSubEntries = [...cjkSubMap.entries()].sort((a, b) => b[0].length - a[0].length);

    const index = { codeEntries, nameGroups, codePrefixMap, segmentMap, primaryWords, cjkEntries, cjkSubEntries };
    matchCache.set(rows, index);
    return index;
  }

  function match(rawText, list, opts = {}) {
    const source = String(rawText ?? '');
    const trimmed = source.trim();
    if (!trimmed || MATCH_PLACEHOLDER.test(trimmed)) return [];
    if (!list || !Array.isArray(list.rows) || !list.rows.length) return [];

    const index = matchBuildIndex(list.rows);
    const cleanText = matchNormalizeText(source);
    const cleanTrimmed = cleanText.trim();
    const limit = Math.max(1, Math.min(50, Number(opts.limit) || 20));
    const covered = [];
    const hits = [];

    const isCovered = (start, end) => covered.some(span => start >= span[0] && end <= span[1]);
    const addSpan = (start, end) => { covered.push([start, end]); };
    const pushHit = (meta, pos, end, score, tier, specific) => {
      hits.push({ meta, pos, end, score, tier, specific });
    };

    // Pass 1: Exact code matches
    for (const item of index.codeEntries) {
      item.regex.lastIndex = 0;
      let m;
      while ((m = item.regex.exec(cleanText)) !== null) {
        const start = m.index, end = start + m[0].length;
        if (isCovered(start, end)) continue;
        const matchedSlice = cleanText.slice(start, end);
        if (item.kind === 'digits') {
          const before = cleanText.slice(Math.max(0, start - 16), start);
          const after = cleanText.slice(end, end + 16);
          const exactOnly = cleanTrimmed === item.raw;
          const hasMarker = MATCH_UNIT_CODE_BEFORE.test(before);
          const phoneOrMoney = /[+$€£¥(]\s*$/.test(before) || /^\s*[)\-]\s*\d/.test(after) || /\d{3}[\s\-]\d{3}/.test(cleanText);
          if (phoneOrMoney || (!exactOnly && !hasMarker)) continue;
        } else if (item.kind === 'short-alpha') {
          const exactCase = matchedSlice === item.raw.toUpperCase();
          if (item.raw.length === 1 && !(cleanTrimmed === item.raw.toUpperCase())) continue;
          if (!exactCase) continue;
          if (MATCH_SHORT_UPPER_BAN.has(matchedSlice)) continue;
          const before = cleanText.slice(Math.max(0, start - 8), start);
          if (matchedSlice === 'LB' && /\d\s*$/.test(before)) continue;
        } else if (item.kind === 'time-like') {
          const before = cleanText.slice(Math.max(0, start - 18), start);
          const after = cleanText.slice(end, end + 18);
          const isLower = matchedSlice === matchedSlice.toLowerCase();
          const exactOnly = cleanTrimmed.toLowerCase() === item.raw.toLowerCase();
          if (!exactOnly && (MATCH_TIME_BEFORE.test(before) || MATCH_TIME_AFTER.test(after) || isLower)) continue;
        }
        addSpan(start, end);
        pushHit(item.meta, start, end, 100, 'code', true);
      }
    }

    // Pass 2: Full product names & aliases (+ dosage narrowing)
    for (const group of index.nameGroups) {
      group.regex.lastIndex = 0;
      let m;
      while ((m = group.regex.exec(cleanText)) !== null) {
        const start = m.index, end = start + m[0].length;
        if (isCovered(start, end)) continue;
        const matchedSlice = cleanText.slice(start, end);
        const nearby = matchExtractNearbyDosages(cleanText, start, end, true);
        if (group.soft || group.short) {
          const isUpper = matchedSlice === matchedSlice.toUpperCase() && /[A-Z]/.test(matchedSlice);
          const exactOnly = cleanTrimmed.toLowerCase() === group.key;
          if (!isUpper && !nearby.size && !exactOnly) continue;
        }
        addSpan(start, end);
        const narrowed = nearby.size ? group.rows.filter(r => [...nearby].some(d => r.dosages.has(d))) : [];
        const base = group.combo ? 95 : 90;
        if (narrowed.length) {
          for (const r of narrowed) pushHit(r, start, end, base + 5, 'name', true);
        } else {
          const specific = group.rows.length === 1;
          for (const r of group.rows) pushHit(r, start, end, base, 'name', specific);
        }
      }
    }

    // Pass 3a: Latin word / prefix / segment / infix substring matches (+ dosage narrowing)
    const tokenRe = /(?<![A-Za-z0-9])([A-Za-z]{3,})(?=(?:\d|$|[^A-Za-z]))/g;
    let tokMatch;
    while ((tokMatch = tokenRe.exec(cleanText)) !== null) {
      const tok = tokMatch[1], start = tokMatch.index, end = start + tok.length;
      if (isCovered(start, end)) continue;
      const low = tok.toLowerCase();
      if (MATCH_STOP.has(low)) continue;
      const followedByDigit = /^\d/.test(cleanText.slice(end, end + 1));
      const nearby = matchExtractNearbyDosages(cleanText, start, end, followedByDigit);
      const isUpper = tok === tok.toUpperCase() && /[A-Z]/.test(tok);
      const softOk = !MATCH_SOFT_WORDS.has(low) || isUpper || nearby.size > 0;
      if (!softOk) continue;

      const matchedRows = new Map(); // meta -> score
      const addRows = (arr, score) => {
        for (const r of arr) {
          if (!matchedRows.has(r) || matchedRows.get(r) < score) matchedRows.set(r, score);
        }
      };

      // Code alpha-prefix (e.g. KLOW -> KLOW80)
      if (index.codePrefixMap.has(low)) addRows(index.codePrefixMap.get(low), 75);
      // Distinctive uppercase catalog segment (e.g. GHK, BPC, HGH, CJC, IGF, AOD, KPV)
      if (index.segmentMap.has(low)) addRows(index.segmentMap.get(low), 72);
      // Prefix / infix of primary catalog words (e.g. reta -> retatrutide, tirz -> tirzepatide, patide -> tirzepatide)
      if (low.length >= 4) {
        for (const [pw, arr] of index.primaryWords) {
          if (pw === low) addRows(arr, 74);
          else if (pw.startsWith(low)) addRows(arr, 68);
          else if (low.length >= 5 && low.length >= pw.length * 0.45 && pw.includes(low)) addRows(arr, 62);
        }
      }

      if (!matchedRows.size) continue;
      // Group matched rows by product family so dosage narrowing operates cleanly per product family.
      const byFamily = new Map();
      for (const [meta, score] of matchedRows.entries()) {
        let bucket = byFamily.get(meta.family);
        if (!bucket) { bucket = []; byFamily.set(meta.family, bucket); }
        bucket.push({ meta, score });
      }
      for (const bucket of byFamily.values()) {
        const narrowed = nearby.size ? bucket.filter(x => [...nearby].some(d => x.meta.dosages.has(d))) : [];
        if (narrowed.length) {
          for (const x of narrowed) pushHit(x.meta, start, end, x.score + 12, 'sub', true);
        } else {
          const specific = bucket.length === 1;
          for (const x of bucket) pushHit(x.meta, start, end, x.score, 'sub', specific);
        }
      }
    }

    // Pass 3b: CJK substring matching (only active if catalog contains CJK names)
    if (index.cjkEntries.length && matchIsCjk(cleanText)) {
      for (const [term, rows] of index.cjkEntries) {
        let from = 0;
        while ((from = cleanText.indexOf(term, from)) !== -1) {
          const start = from, end = from + term.length;
          from = end;
          if (isCovered(start, end)) continue;
          addSpan(start, end);
          const nearby = matchExtractNearbyDosages(cleanText, start, end, true);
          const narrowed = nearby.size ? rows.filter(r => [...nearby].some(d => r.dosages.has(d))) : [];
          if (narrowed.length) {
            for (const r of narrowed) pushHit(r, start, end, 88, 'name', true);
          } else {
            for (const r of rows) pushHit(r, start, end, 82, 'name', rows.length === 1);
          }
        }
      }
      // Also match CJK prefixes (>= 2 chars) and suffixes (>= 3 chars) of longer catalog CJK names
      for (const [sub, rows] of index.cjkSubEntries) {
        let from = 0;
        while ((from = cleanText.indexOf(sub, from)) !== -1) {
          const start = from, end = from + sub.length;
          from = end;
          if (isCovered(start, end)) continue;
          addSpan(start, end);
          const nearby = matchExtractNearbyDosages(cleanText, start, end, true);
          const narrowed = nearby.size ? rows.filter(r => [...nearby].some(d => r.dosages.has(d))) : [];
          if (narrowed.length) {
            for (const r of narrowed) pushHit(r, start, end, 78, 'sub', true);
          } else {
            for (const r of rows) pushHit(r, start, end, 65, 'sub', rows.length === 1);
          }
        }
      }
    }

    if (!hits.length) return [];

    // Pass 4a: Drop any shorter hit strictly nested inside a longer match span (e.g. "B12" or "Lipo-C" inside "Lipo-C with vitamin B12").
    const keptHits = hits.filter(h => !hits.some(o => o.pos <= h.pos && o.end >= h.end && (o.end - o.pos) > (h.end - h.pos)));

    // Pass 4b: Family subsumption (a specific code or dosage-narrowed hit suppresses broad un-narrowed hits of the same or parent family)
    const specificFamilies = [...new Set(keptHits.filter(h => h.specific).map(h => h.meta.family))];
    const familySubsumed = fam => specificFamilies.some(sf => sf === fam || (fam.length >= 4 && sf.startsWith(fam)));
    const bestByRow = new Map();
    for (const h of keptHits) {
      if (!h.specific && familySubsumed(h.meta.family)) continue;
      const prev = bestByRow.get(h.meta.row);
      if (!prev || h.score > prev.score || (h.score === prev.score && h.pos < prev.pos)) {
        bestByRow.set(h.meta.row, h);
      }
    }

    return [...bestByRow.values()]
      .sort((a, b) => (a.pos - b.pos) || (b.score - a.score) || (a.meta.row - b.meta.row))
      .slice(0, limit)
      .map(h => ({
        row: h.meta.row,
        at: h.meta.at,
        code: h.meta.code || h.meta.name,
        name: h.meta.name,
        spec: h.meta.spec,
        price: h.meta.price,
        score: h.score,
        pos: h.pos,
        tier: h.tier,
      }));
  }

  const api = { read, match, LIMITS };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.WA_PRICE_FILE = api;
})(typeof window === 'undefined' ? globalThis : window);
