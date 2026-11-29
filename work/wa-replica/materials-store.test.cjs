const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { create } = require('./site-api.cjs');

const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);
const PDF_TINY = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'latin1');

async function startServer(dir) {
  const api = create({ dir, siteId: 'master' });
  await api.auth.createUser({ username: 'admin', name: '主管', role: 'supervisor', password: 'AdminPassword123', mustChange: false });
  await api.auth.createUser({ username: 'yang', name: '阳', role: 'agent', site: 'yang', password: 'AgentPassword123', mustChange: false });
  await api.auth.createUser({ username: 'lijun', name: '李军', role: 'agent', site: 'lijun', password: 'AgentPassword123', mustChange: false });
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    api.handle(req, res, pathname);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  async function login(username, password) {
    const res = await fetch(base + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    assert.equal(res.status, 200);
    const cookies = res.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
    return cookies;
  }
  async function req(cookie, method, url, { json, binary, headers = {} } = {}) {
    const h = { Cookie: cookie, ...headers };
    let body;
    if (json !== undefined) {
      h['Content-Type'] = 'application/json';
      body = JSON.stringify(json);
    } else if (binary !== undefined) {
      h['Content-Type'] = 'application/octet-stream';
      body = Buffer.concat([Buffer.from(JSON.stringify(binary.meta) + '\n', 'utf8'), binary.bytes]);
    }
    const res = await fetch(base + url, { method, headers: h, body });
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch {}
    return { status: res.status, headers: res.headers, json: parsed, text };
  }
  return {
    base,
    api,
    login,
    req,
    close: () => new Promise(resolve => server.close(() => { api.close(); resolve(); })),
  };
}

test('materials: global reachability, public zone writable by all, employee folders writable only by owner or supervisor', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-scrm-mat-'));
  const srv = await startServer(dir);
  try {
    const cAdmin = await srv.login('admin', 'AdminPassword123');
    const cYang = await srv.login('yang', 'AgentPassword123');
    const cLijun = await srv.login('lijun', 'AgentPassword123');

    // 1. Initial zones include public + own folder + colleague folder
    const initYang = await srv.req(cYang, 'GET', '/api/site/materials');
    assert.equal(initYang.status, 200);
    assert.equal(initYang.json.myZone, 'yang');
    assert.deepEqual(initYang.json.zones.map(z => z.id), ['public', 'yang', 'lijun']);
    assert.equal(initYang.json.zones.find(z => z.id === 'public').editable, true);
    assert.equal(initYang.json.zones.find(z => z.id === 'yang').editable, true);
    assert.equal(initYang.json.zones.find(z => z.id === 'lijun').editable, false);

    // 2. ETag 304 check
    const etag = initYang.headers.get('etag');
    const notMod = await srv.req(cYang, 'GET', '/api/site/materials', { headers: { 'If-None-Match': etag } });
    assert.equal(notMod.status, 304);

    // 3. Yang creates group & uploads real PNG in PUBLIC zone + real PDF in YANG's folder
    const pubGroup = await srv.req(cYang, 'POST', '/api/site/materials/groups', { json: { zone: 'public', name: '产品实拍图', note: '统一素材' } });
    assert.equal(pubGroup.status, 200);
    const pubImg = await srv.req(cYang, 'POST', '/api/site/materials/item', {
      binary: {
        meta: { zone: 'public', groupId: pubGroup.json.group.id, type: 'rich', title: 'TR30 西林瓶实拍', body: '批次纯度 >99%', fileName: 'tr30.png', fileType: 'image/png' },
        bytes: PNG_1X1,
      },
    });
    assert.equal(pubImg.status, 200);
    assert.equal(pubImg.json.item.fileMime, 'image/png');
    assert.equal(pubImg.json.item.fileSize, PNG_1X1.length);

    const yangGroup = await srv.req(cYang, 'POST', '/api/site/materials/groups', { json: { zone: 'yang', name: 'COA 报告' } });
    assert.equal(yangGroup.status, 200);
    const yangPdf = await srv.req(cYang, 'POST', '/api/site/materials/item', {
      binary: {
        meta: { zone: 'yang', groupId: yangGroup.json.group.id, type: 'document', title: 'TR30 检测报告', fileName: 'TR30_COA.pdf', fileType: 'application/pdf' },
        bytes: PDF_TINY,
      },
    });
    assert.equal(yangPdf.status, 200);
    assert.equal(yangPdf.json.item.fileMime, 'application/pdf');

    // 4. Lijun can globally READ and FETCH both public image AND Yang's PDF!
    const listLijun = await srv.req(cLijun, 'GET', '/api/site/materials');
    assert.equal(listLijun.status, 200);
    assert.equal(listLijun.json.items.length, 2);

    const fetchPdf = await fetch(srv.base + `/api/site/materials/file?id=${yangPdf.json.item.id}`, { headers: { Cookie: cLijun } });
    assert.equal(fetchPdf.status, 200);
    assert.equal(fetchPdf.headers.get('content-type'), 'application/pdf');
    assert(fetchPdf.headers.get('content-disposition').startsWith('inline;'));
    const fetchedBuf = Buffer.from(await fetchPdf.arrayBuffer());
    assert.deepEqual(fetchedBuf, PDF_TINY);

    // 5. Lijun CAN edit public zone item, CANNOT create group / edit / delete in Yang's folder!
    const editPub = await srv.req(cLijun, 'POST', '/api/site/materials/item', {
      json: { id: pubImg.json.item.id, zone: 'public', groupId: pubGroup.json.group.id, type: 'rich', title: 'TR30 西林瓶实拍（最新）', body: '批次纯度 >99%，现货直发' },
    });
    assert.equal(editPub.status, 200);
    assert.equal(editPub.json.item.title, 'TR30 西林瓶实拍（最新）');
    assert.equal(editPub.json.item.fileSize, PNG_1X1.length); // existing file preserved!

    const badGroup = await srv.req(cLijun, 'POST', '/api/site/materials/groups', { json: { zone: 'yang', name: '越权分组' } });
    assert.equal(badGroup.status, 403);
    const badDel = await srv.req(cLijun, 'DELETE', '/api/site/materials/item', { json: { ids: [yangPdf.json.item.id] } });
    assert.equal(badDel.status, 403);

    // 6. Supervisor CAN move Yang's PDF to public and delete empty group
    const moveRes = await srv.req(cAdmin, 'POST', '/api/site/materials/move', { json: { ids: [yangPdf.json.item.id], zone: 'public', groupId: '' } });
    assert.equal(moveRes.status, 200);
    assert.equal(moveRes.json.moved, 1);

    const delYangGroup = await srv.req(cYang, 'DELETE', '/api/site/materials/groups', { json: { id: yangGroup.json.group.id } });
    assert.equal(delYangGroup.status, 200);

    // 7. File security: fake SVG as image rejected; HTML uploaded as document served as attachment octet-stream (never inline!)
    const fakeSvg = await srv.req(cYang, 'POST', '/api/site/materials/item', {
      binary: {
        meta: { zone: 'public', type: 'image', title: 'bad svg', fileName: 'x.svg', fileType: 'image/svg+xml' },
        bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      },
    });
    assert.equal(fakeSvg.status, 400);
    assert.equal(fakeSvg.json.error, 'invalid-file');

    const htmlDoc = await srv.req(cYang, 'POST', '/api/site/materials/item', {
      binary: {
        meta: { zone: 'public', type: 'document', title: 'raw html', fileName: 'page.html', fileType: 'text/html' },
        bytes: Buffer.from('<html><script>alert(1)</script></html>'),
      },
    });
    assert.equal(htmlDoc.status, 200);
    const fetchHtml = await fetch(srv.base + `/api/site/materials/file?id=${htmlDoc.json.item.id}`, { headers: { Cookie: cYang } });
    assert.equal(fetchHtml.headers.get('content-type'), 'application/octet-stream');
    assert(fetchHtml.headers.get('content-disposition').startsWith('attachment;'));

    // 8. Deleting item removes binary from disk cleanly
    const fileOnDisk = path.join(dir, 'materials-files', `${pubImg.json.item.id}.bin`);
    assert.equal(fs.existsSync(fileOnDisk), true);
    const delItem = await srv.req(cLijun, 'DELETE', '/api/site/materials/item', { json: { ids: [pubImg.json.item.id] } });
    assert.equal(delItem.status, 200);
    assert.equal(fs.existsSync(fileOnDisk), false);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
