// Tests of the reader of price lists (fidelity-pricefile.js), which the page loads as pricefile.js.
// Run with Node 22.13 or newer:  node --test work/wa-replica/price-file.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { read, LIMITS } = require('./fidelity-pricefile.js');

// ---- making files: a zip archive, and the parts of a workbook ----
// packed: true deflates a part, false stores it; lie makes the archive state a wrong unpacked size.
function zip(parts, { packed = true, lie = null } = {}) {
  const local = [], central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(parts)) {
    const raw = Buffer.from(content), body = packed ? zlib.deflateRawSync(raw) : raw, label = Buffer.from(name);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(packed ? 8 : 0, 8);
    head.writeUInt32LE(zlib.crc32(raw), 14);
    head.writeUInt32LE(body.length, 18);
    head.writeUInt32LE(lie ?? raw.length, 22);
    head.writeUInt16LE(label.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(packed ? 8 : 0, 10);
    entry.writeUInt32LE(zlib.crc32(raw), 16);
    entry.writeUInt32LE(body.length, 20);
    entry.writeUInt32LE(lie ?? raw.length, 24);
    entry.writeUInt16LE(label.length, 28);
    entry.writeUInt32LE(offset, 42);
    local.push(head, label, body);
    central.push(entry, label);
    offset += 30 + label.length + body.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(parts).length, 8);
  end.writeUInt16LE(Object.keys(parts).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...local, directory, end]));
}
const xml = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const letters = n => (n >= 26 ? letters(Math.floor(n / 26) - 1) : '') + String.fromCharCode(65 + (n % 26));
// One sheet from rows of cells: a number is stored as a number, a text among the shared texts, an empty cell is
// left out — as a spreadsheet program writes them.
function sheetParts(rows) {
  const shared = [];
  const cell = (value, r, c) => {
    if (value === '' || value === null || value === undefined) return '';
    const ref = letters(c) + (r + 1);
    if (typeof value === 'number') return `<c r="${ref}"><v>${value}</v></c>`;
    if (typeof value === 'object') return `<c r="${ref}"${value.attrs || ''}>${value.body}</c>`;
    return `<c r="${ref}" t="s"><v>${shared.push(value) - 1}</v></c>`;
  };
  const data = rows.map((row, r) => `<row r="${r + 1}">${row.map((value, c) => cell(value, r, c)).join('')}</row>`).join('');
  return {
    sheet: `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${data}</sheetData></worksheet>`,
    strings: `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${shared.map(s => `<si><t>${xml(s)}</t></si>`).join('')}</sst>`,
  };
}
function workbook(rows, options = {}) {
  const { sheet, strings } = sheetParts(rows);
  return zip({
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    'xl/workbook.xml': '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': sheet,
    'xl/sharedStrings.xml': strings,
  }, options);
}
const csv = text => new TextEncoder().encode(text);
const refused = async (bytes, code) => assert.equal(await read(bytes).then(() => 'read', e => e.code || 'thrown: ' + e.message), code);

// The shape of the owner's list: a title above the header, a name written once for several lines (cells that span
// the lines of a product), one column of prices.
const OWN = [
  ['product quotation'],
  ['short', 'full', 'specification', 'Price ($)'],
  ['PRDA01', 'Product Alpha', '100*10 Units', 40],
  ['PRDA02', '', '200*10 Units', 50],
  ['PRDA03', '', '150*10 Units', 55.5],
  ['PRDB01', 'Product Beta', '120*10 Units', 72],
  ['PRDB02', '', '60*10 Units', 290.1],
];

test('a workbook: the title above the header is passed over, a name written once is carried down, prices stay as the file gives them', async () => {
  const list = await read(workbook(OWN));
  assert.deepEqual(list.columns, { code: 'short', name: 'full', spec: 'specification', prices: ['Price ($)'] });
  assert.deepEqual(list.rows, [
    { code: 'PRDA01', name: 'Product Alpha', spec: '100*10 Units', prices: ['40'] },
    { code: 'PRDA02', name: 'Product Alpha', spec: '200*10 Units', prices: ['50'] },
    { code: 'PRDA03', name: 'Product Alpha', spec: '150*10 Units', prices: ['55.5'] },
    { code: 'PRDB01', name: 'Product Beta', spec: '120*10 Units', prices: ['72'] },
    { code: 'PRDB02', name: 'Product Beta', spec: '60*10 Units', prices: ['290.1'] },
  ]);
  assert.equal(list.skipped, 0);
});

test('a workbook whose parts are stored, not deflated, reads the same; so does an ArrayBuffer', async () => {
  const stored = workbook(OWN, { packed: false });
  assert.deepEqual((await read(stored)).rows, (await read(workbook(OWN))).rows);
  assert.equal((await read(stored.buffer.slice(stored.byteOffset, stored.byteOffset + stored.byteLength))).rows.length, 5);
});

test('a number keeps its digits; the tail a binary fraction leaves is taken off; a price in the thousands keeps its comma', async () => {
  const list = await read(workbook([
    ['code', 'name', 'price'],
    ['A1', 'One', { body: '<v>100.90000000000001</v>' }],
    ['A2', 'Two', { body: '<v>1.5E3</v>' }],
    ['A3', 'Three', { body: '<v>0.30000000000000004</v>' }],
    ['A4', 'Four', 1200],
    ['A5', 'Five', '1,200.50'],
  ]));
  assert.deepEqual(list.rows.map(r => r.prices[0]), ['100.9', '1500', '0.3', '1200', '1,200.50']);
});

test('a price written with its currency sign is a price and stays as it is written', async () => {
  const list = await read(csv('code,name,price,note\nA,One,$40,x\nB,Two,"$1,200.50",y\nC,Three,40 €,z\n'));
  assert.deepEqual(list.columns, { code: 'code', name: 'name', spec: 'note', prices: ['price'] });
  assert.deepEqual(list.rows.map(r => r.prices[0]), ['$40', '$1,200.50', '40 €']);
});

test('several columns of prices are all kept, each under its header', async () => {
  const list = await read(workbook([
    ['SKU', 'Product', 'Pack', '1-99 ($)', '100+ ($)', 'Note'],
    ['K-1', 'Kit one', '10 pcs', 12, 10.5, 'new'],
    ['K-2', 'Kit two', '20 pcs', 20, '', 'old'],
  ]));
  assert.deepEqual(list.columns.prices, ['1-99 ($)', '100+ ($)']);
  assert.deepEqual(list.rows, [
    { code: 'K-1', name: 'Kit one', spec: '10 pcs', prices: ['12', '10.5'] },
    { code: 'K-2', name: 'Kit two', spec: '20 pcs', prices: ['20', ''] },
  ]);
});

test('codes that are numbers are codes: the leftmost column and a column called a code are never prices', async () => {
  const left = await read(workbook([['item', 'name', 'price'], [1001, 'One', 5], [1002, 'Two', 6]]));
  assert.deepEqual(left.rows.map(r => [r.code, r.prices]), [['1001', ['5']], ['1002', ['6']]]);
  const named = await read(workbook([['name', 'SKU', 'price'], ['One', 1001, 5], ['Two', 1002, 6]]));
  assert.deepEqual(named.columns, { code: 'name', name: 'SKU', spec: '', prices: ['price'] });
});

test('two columns are enough: a code and a price', async () => {
  const list = await read(workbook([['code', 'USD'], ['A', 1], ['B', 2]]));
  assert.deepEqual(list.columns, { code: 'code', name: '', spec: '', prices: ['USD'] });
  assert.deepEqual(list.rows, [{ code: 'A', name: '', spec: '', prices: ['1'] }, { code: 'B', name: '', spec: '', prices: ['2'] }]);
});

test('a line without a price is left out and counted; an empty line is not counted', async () => {
  const list = await read(workbook([
    ['code', 'name', 'price'],
    ['A', 'One', 1],
    ['', '', ''],
    ['B', 'Two', ''],
    ['Discontinued'],
    ['C', 'Three', 3],
  ]));
  assert.deepEqual(list.rows.map(r => r.code), ['A', 'C']);
  assert.equal(list.skipped, 2);
});

test('texts are read as texts: runs of rich text are joined, phonetic guides left out, entities decoded, markup kept as it is written', async () => {
  const list = await read(workbook([
    ['code', 'name', 'price'],
    ['R1', { attrs: ' t="inlineStr"', body: '<is><r><t>Rich </t></r><r><t xml:space="preserve">text</t></r><rPh><t>guide</t></rPh></is>' }, 1],
    ['R2', 'Salt & <b>pepper</b>', 2],
    ['R3', { attrs: ' t="str"', body: '<f>CONCATENATE("a","b")</f><v>ab</v>' }, 3],
  ]));
  assert.deepEqual(list.rows.map(r => r.name), ['Rich text', 'Salt & <b>pepper</b>', 'ab']);
});

test('a cell is cut at the limit and its white space made single', async () => {
  const list = await read(workbook([['code', 'name', 'price'], ['L', 'a  b\n c' + 'x'.repeat(400), 1]]));
  assert.equal(list.rows[0].name.length, LIMITS.cell);
  assert(list.rows[0].name.startsWith('a b cx'));
});

test('the first sheet that holds a table is used; a part named from the root of the archive is found', async () => {
  const first = sheetParts([['only a title']]), second = sheetParts([['code', 'price'], ['Z', 9]]);
  const book = zip({
    'xl/workbook.xml': '<workbook xmlns:r="x"><sheets><sheet name="Cover" sheetId="1" r:id="rId1"/><sheet name="Prices" sheetId="2" r:id="rId2"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId2" Target="/xl/worksheets/prices.xml"/><Relationship Id="rId1" Target="worksheets/cover.xml"/></Relationships>',
    'xl/worksheets/cover.xml': first.sheet,
    'xl/worksheets/prices.xml': second.sheet.replace(/t="s"><v>(\d+)<\/v>/g, (all, n) => `t="inlineStr"><is><t>${['code', 'price', 'Z'][n]}</t></is>`),
  });
  assert.deepEqual((await read(book)).rows, [{ code: 'Z', name: '', spec: '', prices: ['9'] }]);
});

test('a text file: commas, semicolons or tabs between the cells; quoted cells; either kind of line end; a mark at the start', async () => {
  const want = [
    { code: 'A1', name: 'Bolt, steel', spec: '10 "long"', prices: ['1.50'] },
    { code: 'A2', name: 'Nut', spec: '', prices: ['0.25'] },
  ];
  for (const mark of [',', ';', '\t']) {
    for (const end of ['\n', '\r\n']) {
      const lines = [['code', 'name', 'spec', 'price'], ['A1', '"Bolt, steel"', '"10 ""long"""', '1.50'], ['A2', 'Nut', '', '0.25']].map(l => l.join(mark)).join(end);
      const list = await read(csv('﻿' + lines + end));
      assert.deepEqual(list.rows, want, JSON.stringify(mark) + ' ' + JSON.stringify(end));
      assert.deepEqual(list.columns, { code: 'code', name: 'name', spec: 'spec', prices: ['price'] });
    }
  }
});

test('a text file in Chinese with a currency in the header', async () => {
  const list = await read(csv('简称,全称,规格,单价（美元 $）\nA1,阿尔法,10 件,40\nA2,,20 件,50\n'));
  assert.deepEqual(list.columns, { code: '简称', name: '全称', spec: '规格', prices: ['单价（美元 $）'] });
  assert.deepEqual(list.rows[1], { code: 'A2', name: '阿尔法', spec: '20 件', prices: ['50'] });
});

test('a CSV with a single-cell title row above comma-separated columns still detects commas', async () => {
  const list = await read(csv('Product Quotation 2026\ncode,name,spec,Price ($)\nPRDA01,Alpha,100 Units,0.004\n'));
  assert.deepEqual(list.columns, { code: 'code', name: 'name', spec: 'spec', prices: ['Price ($)'] });
  assert.deepEqual(list.rows, [{ code: 'PRDA01', name: 'Alpha', spec: '100 Units', prices: ['0.004'] }]);
});

test('files that are not a price list are refused with a reason', async () => {
  await refused(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]), 'old-excel');
  await refused(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22]), 'unreadable');
  await refused(zip({ 'word/document.xml': '<w:document/>' }), 'unreadable');
  await refused(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 13]), 'unreadable');
  await refused(csv('just one line of words'), 'no-table');
  await refused(new Uint8Array(2), 'no-table');
  await refused(csv('code,name\nA,One\nB,Two\n'), 'no-prices');
  await refused(csv('code,name,price\n'), 'no-prices');
  await refused(workbook([['only a title']]), 'no-table');
  await refused(new Uint8Array(LIMITS.bytes + 1), 'too-large');
});

test('a list longer than the limit is refused, in a text file and in a workbook', async () => {
  const lines = ['code,price'];
  for (let i = 0; i <= LIMITS.rows; i++) lines.push(`C${i},${i + 1}`);
  await refused(csv(lines.join('\n')), 'too-many-rows');
  assert.equal((await read(csv(lines.slice(0, -1).join('\n')))).rows.length, LIMITS.rows);
  const rows = [['code', 'price']];
  for (let i = 0; i <= LIMITS.rows + 60; i++) rows.push(['C' + i, i + 1]);
  await refused(workbook(rows), 'too-many-rows');
});

test('a list whose texts take more room than the limit is refused', async () => {
  const lines = ['code,name,spec,price'];
  for (let i = 0; i < 2500; i++) lines.push(`C${i},${'n'.repeat(190)},${'s'.repeat(190)},${i + 1}`);
  await refused(csv(lines.join('\n')), 'too-long');
  assert.equal((await read(csv(lines.slice(0, 2001).join('\n')))).rows.length, 2000);
});

test('a part that unpacks to more than the limit is refused, whatever size the archive states for it', async () => {
  const huge = Buffer.alloc(LIMITS.part + 1024, 0x20);
  const honest = zip({ 'xl/workbook.xml': '<workbook/>', 'xl/worksheets/sheet1.xml': huge });
  assert(honest.length < LIMITS.bytes, 'the archive itself is small: ' + honest.length);
  await refused(honest, 'unreadable');
  await refused(zip({ 'xl/workbook.xml': '<workbook/>', 'xl/worksheets/sheet1.xml': huge }, { lie: 1000 }), 'unreadable');
});

// ---- message product matching (code, full name, alias, substring + dosage narrowing) ----
const { match } = require('./fidelity-pricefile.js');

const SAMPLE_LIST = {
  currency: 'USD',
  columns: { code: '简称', name: '名称', spec: '规格', prices: ['售价'] },
  rows: [
    { code: 'TR10', name: 'Tirzepatide', spec: '10mg*10 vials', prices: ['40'] },
    { code: 'TR20', name: 'Tirzepatide', spec: '20mg*10 vials', prices: ['70'] },
    { code: 'TR30', name: 'Tirzepatide', spec: '30mg*10 vials', prices: ['100'] },
    { code: 'TR60', name: 'Tirzepatide', spec: '60mg*10 vials', prices: ['185'] },
    { code: 'TR100', name: 'Tirzepatide', spec: '100mg*10 vials', prices: ['290'] },
    { code: 'RT20', name: 'Retatrutide', spec: '20mg*10 vials', prices: ['80'] },
    { code: 'RT40', name: 'Retatrutide', spec: '40mg*10 vials', prices: ['140'] },
    { code: 'RT60', name: 'Retatrutide', spec: '60mg*10 vials', prices: ['195'] },
    { code: 'SM2', name: 'Semaglutide', spec: '2mg*10 vials', prices: ['22'] },
    { code: 'SM20', name: 'Semaglutide', spec: '20mg*10 vials', prices: ['68'] },
    { code: 'CU50', name: 'GHK-CU', spec: '50mg*10 vials', prices: ['35'] },
    { code: 'CU100', name: 'GHK-CU', spec: '100mg*10 vials', prices: ['58'] },
    { code: 'BC5', name: 'BPC 157', spec: '5mg*10 vials', prices: ['30'] },
    { code: 'BC10', name: 'BPC 157', spec: '10mg*10 vials', prices: ['52'] },
    { code: 'TB5(BT)', name: 'TB500(Thymosin B4 Acetate)', spec: '5mg*10 vials', prices: ['45'] },
    { code: 'TB10(BT)', name: 'TB500(Thymosin B4 Acetate)', spec: '10mg*10 vials', prices: ['78'] },
    { code: 'BB10', name: 'BPC-157 + TB-500', spec: '5mg+5mg*10 vials', prices: ['66'] },
    { code: 'MT-2', name: 'Melanotan II', spec: '10mg*10 vials', prices: ['32'] },
    { code: 'KLOW80', name: 'KLOW Blend', spec: '80mg*10 vials', prices: ['115'] },
    { code: 'GLOW70', name: 'GLOW Blend', spec: '70mg*10 vials', prices: ['95'] },
    { code: 'Lipo-C', name: 'Lipo-C', spec: '10ml*10 vials', prices: ['55'] },
    { code: 'TR20/RT40', name: 'Tirz+Reta Combo', spec: '60mg*10 vials', prices: ['175'] },
    { code: 'NJ500', name: 'NAD+', spec: '500mg*10 vials', prices: ['62'] },
    { code: 'KP10', name: 'LYSINE-PROLINE-VALINE(KPV)', spec: '10mg*10 vials', prices: ['44'] },
    { code: 'G10k', name: 'HCG', spec: '10000iu*10 vials', prices: ['88'] },
    { code: 'CJC5N', name: 'CJC-1295 no DAC', spec: '5mg*10 vials', prices: ['56'] },
    { code: 'CJC5W', name: 'CJC-1295 with DAC', spec: '5mg*10 vials', prices: ['68'] },
    { code: 'TI', name: 'Titanium Vial Cap', spec: '100pcs', prices: ['12'] },
    { code: 'LB', name: 'Lemon Bottle', spec: '10ml*5 vials', prices: ['48'] },
    { code: '322', name: 'Special Vial 322', spec: '10ml', prices: ['25'] },
    { code: '10AM', name: '5-amino-1mg', spec: '10mg*10 vials', prices: ['54'] },
    { code: '50AM', name: '5-amino-1mg', spec: '50mg*10 vials', prices: ['120'] },
    { code: 'WA10', name: 'bac.water', spec: '10ml*10 vials', prices: ['18'] },
  ],
};

const codes = (text, list = SAMPLE_LIST) => match(text, list).map(m => m.code);

test('match finds exact product codes regardless of case, spacing, hyphen or parenthetical suffix', () => {
  assert.deepEqual(codes('Tr60'), ['TR60']);
  assert.deepEqual(codes('tr20'), ['TR20']);
  assert.deepEqual(codes('Hi, price for TR-60 and RT 40?'), ['TR60', 'RT40']);
  assert.deepEqual(codes('有TR60mg现货吗？'), ['TR60']);
  assert.deepEqual(codes('MT2 please'), ['MT-2']);
  assert.deepEqual(codes('Need TB5 and LipoC'), ['TB5(BT)', 'Lipo-C']);
  assert.deepEqual(codes('Quote TR20+RT40'), ['TR20/RT40']);
  assert.deepEqual(codes('TR100 only'), ['TR100']);
  assert.deepEqual(codes('SM20 price'), ['SM20']);
});

test('match resolves full names, parenthetical aliases and narrows cleanly by dosage', () => {
  assert.deepEqual(codes('How much is Tirzepatide 30mg?'), ['TR30']);
  assert.deepEqual(codes('GHK-Cu 50 price'), ['CU50']);
  assert.deepEqual(codes('BPC-157 10mg please'), ['BC10']);
  assert.deepEqual(codes('BPC-157 + TB-500 10mg'), ['BB10']);
  assert.deepEqual(codes('NAD+ 500'), ['NJ500']);
  assert.deepEqual(codes('Do you sell KPV?'), ['KP10']);
  assert.deepEqual(codes('CJC-1295 no DAC 5mg'), ['CJC5N']);
  assert.deepEqual(codes('HCG 10000iu'), ['G10k']);
  assert.deepEqual(codes('bac water 10ml'), ['WA10']);
  assert.deepEqual(codes('Lemon Bottle price?'), ['LB']);
});

test('match supports substring and prefix queries with dosage narrowing (including Spanish connectors)', () => {
  assert.deepEqual(codes('What is the minimum order quantity?hola me interesa  Reta de 40 cuánto cuesta'), ['RT40']);
  assert.deepEqual(codes('Reta 40 is $139.6'), ['RT40']);
  assert.deepEqual(codes('Reta40多少钱'), ['RT40']);
  assert.deepEqual(codes('Tirz 60 and Reta 20'), ['TR60', 'RT20']);
  assert.deepEqual(codes('Reta 40 and 60'), ['RT40', 'RT60']);
  assert.deepEqual(codes('KLOW price?'), ['KLOW80']);
  assert.deepEqual(codes('GLOW 70mg'), ['GLOW70']);
  assert.deepEqual(codes('BPC 10mg'), ['BC10']);
  assert.deepEqual(codes('Tirzepatide'), ['TR10', 'TR20', 'TR30', 'TR60', 'TR100']);
});

test('match subsumes broad family name when outbound quote line already carries exact SKU code', () => {
  assert.deepEqual(codes('Tirzepatide TR10 (10mg*10 vials): $40 x 1 = $40'), ['TR10']);
  assert.deepEqual(codes('Tirzepatide TR10 (10mg*10 vials): $40\nRetatrutide RT40 (40mg*10 vials): $140'), ['TR10', 'RT40']);
  assert.deepEqual(codes('a 30 mg vial of Tirze'), ['TR30']);
  const extra = {
    ...SAMPLE_LIST,
    rows: [
      ...SAMPLE_LIST.rows,
      { code: 'MS40', name: 'MOTS-C', spec: '40mg*10 vials', prices: ['120'] },
      { code: 'MS10', name: 'MOTS-C', spec: '10mg*10 vials', prices: ['45'] },
      { code: 'CA20', name: 'Cardiogen', spec: '20mg*10 vials', prices: ['60'] },
      { code: 'LC216', name: 'Lipo-C with vitamins B12', spec: '10mg*10 vials', prices: ['52'] },
    ],
  };
  assert.deepEqual(codes('Mots=C 40 mg / 1 box', extra), ['MS40']);
  assert.deepEqual(codes('LC216 · Lipo-C with vitamin B12 · 10mg*20 vials: $104', extra), ['LC216']);
  assert.deepEqual(codes('30 y 60 minutos antes de hacer cardio.', extra), []);
});

test('match guards against false positives on casual chat, phone numbers, Spanish, clock times and short codes', () => {
  for (const noise of [
    'Hi',
    'What are you up to?',
    "I'm eating",
    "Actually, I was just thinking of you! We have a few best-selling items right now that are super popular with our customers.",
    'Español. Estoy en Puerto Rico',
    'Hola, esto es para ti amigo',
    'De nada, querida Gianna. No llega nadie me a llamado.',
    'Call me at +1 (322) 555-0375 please',
    'See you at 10am tomorrow',
    'Package weighs 2 lb',
    'I like lemon water every morning',
    'Your skin will glow nicely',
    'Retail store caretaker',
    '[图片]',
    'https://example.com/tr60-promo',
  ]) {
    assert.deepEqual(codes(noise), [], `unexpected match on: ${noise}`);
  }
  // Explicit short/numeric/time-like codes still match when clearly intended
  assert.deepEqual(codes('Price for TI?'), ['TI']);
  assert.deepEqual(codes('322'), ['322']);
  assert.deepEqual(codes('code 322'), ['322']);
  assert.deepEqual(codes('10AM'), ['10AM']);
  assert.deepEqual(codes('50am'), ['50AM']);
});

test('match supports Chinese product names and substrings', () => {
  const zhList = {
    currency: 'USD',
    columns: { code: '简称', name: '名称', spec: '规格', prices: ['售价'] },
    rows: [
      { code: 'SM10', name: '司美格鲁肽', spec: '10mg*10支', prices: ['45'] },
      { code: 'TR30', name: '替尔泊肽', spec: '30mg*10支', prices: ['100'] },
      { code: 'TR60', name: '替尔泊肽', spec: '60mg*10支', prices: ['185'] },
    ],
  };
  assert.deepEqual(codes('替尔泊肽30mg多少钱', zhList), ['TR30']);
  assert.deepEqual(codes('司美有货吗', zhList), ['SM10']);
  assert.deepEqual(codes('你好，请问价格表发一下', zhList), []);
});
