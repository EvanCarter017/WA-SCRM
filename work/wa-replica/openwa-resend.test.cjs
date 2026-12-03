const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const openwaSrc = fs.readFileSync(path.join(__dirname, 'fidelity-openwa.js'), 'utf8');
const aiSrc = fs.readFileSync(path.join(__dirname, 'fidelity-ai.js'), 'utf8');
const opsSrc = fs.readFileSync(path.join(__dirname, 'fidelity-operations.js'), 'utf8');

function extractSlice(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker);
  assert(s !== -1, `Missing start marker: ${startMarker}`);
  const e = src.indexOf(endMarker, s);
  assert(e !== -1, `Missing end marker: ${endMarker}`);
  return src.slice(s, e);
}

const markCode = extractSlice(
  openwaSrc,
  '  function openwaCanResend(m) {',
  '  // The page\'s three states of a number:'
);

const deliverCode = extractSlice(
  openwaSrc,
  '  // Confirmed failures (WA ack -1,',
  '  // Idempotent direct send used by AI candidate ghost bubbles:'
);

const dedupHelpers = extractSlice(
  openwaSrc,
  '  function openwaChatFromMessageId(messageId) {',
  '  function openwaJoin(keep, drop) {'
);

// Mirrors openwa-link.cjs POST /api/wa/send idempotency digest & cached outcome semantics.
function makeServerSimulator(onUpstreamSend) {
  const sent = new Map();
  let upstreamCount = 0;
  return {
    get upstreamCount() { return upstreamCount; },
    async call(method, endpoint, body) {
      assert.equal(method, 'POST');
      assert.equal(endpoint, 'send');
      const key = body.quotedMessageId ? [body.account, body.to, body.text, body.quotedMessageId] : [body.account, body.to, body.text];
      const digest = crypto.createHash('sha256').update(JSON.stringify(key)).digest('hex');
      const earlier = sent.get(body.requestId);
      if (earlier && earlier.digest !== digest) return { status: 409, body: { error: 'request-conflict' } };
      if (earlier?.outcome) return { status: 200, body: earlier.outcome };
      if (!earlier) sent.set(body.requestId, { digest, outcome: null });
      upstreamCount += 1;
      const res = await onUpstreamSend(body, upstreamCount);
      if (res.status === 200 && res.body?.messageId) {
        sent.get(body.requestId).outcome = res.body;
      }
      return res;
    },
  };
}

function makeHarness(initialCustomer, initialMessages, onUpstreamSend) {
  let idSeq = 100;
  const server = makeServerSimulator(onUpstreamSend);
  const toasts = [];
  let persists = 0;
  let refreshes = 0;
  const data = {
    accounts: [{ id: initialCustomer.account || 'acc1', name: 'Irene', state: 'online' }],
    customers: [{ ...initialCustomer }],
    messages: { [initialCustomer.id]: initialMessages.map(m => ({ ...m })) },
  };
  const sandbox = {
    data,
    fidPhoneDigits: p => String(p || '').replace(/\D/g, ''),
    nextId: prefix => `${prefix}${++idSeq}`,
    openwaCall: (method, endpoint, body) => server.call(method, endpoint, body),
    openwaAfterHandoffAt: (_list, ts) => Number(ts) || 1796325000000,
    openwaClock: () => '03:05',
    icon: name => `<i data-i="${name}"></i>`,
    fidActionID: id => `data-id="${id}"`,
    toast: msg => toasts.push(msg),
    persist: () => { persists += 1; },
    openwaRefresh: () => { refreshes += 1; },
  };
  vm.runInNewContext(
    `${markCode}\n${dedupHelpers}\n${deliverCode}\nthis.__exports = { openwaCanResend, openwaMessageMark, openwaPrepareResend, openwaDeliver };`,
    sandbox,
    { filename: 'fidelity-openwa-resend-slice.js' }
  );
  return {
    data,
    server,
    toasts,
    get persists() { return persists; },
    get refreshes() { return refreshes; },
    ...sandbox.__exports,
  };
}

test('failed ack -1 after @c.us -> @lid upgrade mints a fresh requestId and succeeds on Retry (site-lijun regression)', async () => {
  const customer = {
    id: 'cmx7x00rrtknn',
    name: '+1 (939) 419-1073',
    phone: '+1 (939) 419-1073',
    waChat: '19394191073@c.us',
    account: 'amwufpyreymjm',
  };
  const msg = {
    id: 'mmx7x9bleoadq',
    side: 'out',
    text: 'Hi! Delivery update.',
    time: '03:02',
    at: 1796324547000,
    request: 'rmx7x97s1s7uz',
    status: 'sending',
  };
  const seenTargets = [];
  const h = makeHarness(customer, [msg], (body, n) => {
    seenTargets.push({ to: body.to, requestId: body.requestId });
    return {
      status: 200,
      body: {
        messageId: `true_132225047736555@lid_3EB0TRY${n}`,
        timestamp: 1796324552000 + n * 10000,
      },
    };
  });

  const c = h.data.customers[0];
  const m = h.data.messages[c.id][0];

  // 1. Initial send goes out to @c.us and upgrades customer waChat to @lid.
  await h.openwaDeliver(c, m);
  assert.equal(m.status, 'sent');
  assert.equal(m.wa, 'true_132225047736555@lid_3EB0TRY1');
  assert.equal(c.waChat, '132225047736555@lid');
  assert.equal(m.to, undefined);

  // 2. WhatsApp rejects delivery asynchronously via ack: -1.
  m.status = 'failed';

  // 3. Employee clicks Retry: must rotate requestId, clear dead wa id, and transmit fresh to @lid.
  assert.equal(h.openwaCanResend(m), true);
  assert.equal(h.openwaPrepareResend(m), true);
  assert.notEqual(m.request, 'rmx7x97s1s7uz');
  assert.equal(m.wa, undefined);
  assert.equal(m.status, 'sending');

  await h.openwaDeliver(c, m);
  assert.equal(h.server.upstreamCount, 2);
  assert.equal(m.status, 'sent');
  assert.equal(m.wa, 'true_132225047736555@lid_3EB0TRY2');
  assert.equal(m.error, undefined);
  assert.equal(seenTargets[0].to, '19394191073@c.us');
  assert.equal(seenTargets[1].to, '132225047736555@lid');
  assert.notEqual(seenTargets[0].requestId, seenTargets[1].requestId);
});

test('failed ack -1 on existing @lid chat genuinely resends instead of returning cached dead outcome', async () => {
  const customer = {
    id: 'c1',
    name: 'Alice',
    phone: '+14695550101',
    waChat: '155500011112222@lid',
    account: 'acc1',
  };
  const msg = {
    id: 'm1',
    side: 'out',
    text: 'Checking in',
    time: '03:02',
    at: 1796324547000,
    request: 'r-orig',
    status: 'sending',
  };
  const h = makeHarness(customer, [msg], (_body, n) => ({
    status: 200,
    body: { messageId: `true_155500011112222@lid_MSG${n}`, timestamp: 1796324552000 + n * 1000 },
  }));
  const c = h.data.customers[0];
  const m = h.data.messages[c.id][0];

  await h.openwaDeliver(c, m);
  assert.equal(m.wa, 'true_155500011112222@lid_MSG1');
  assert.equal(h.server.upstreamCount, 1);

  m.status = 'failed';
  assert.equal(h.openwaPrepareResend(m), true);
  await h.openwaDeliver(c, m);

  assert.equal(h.server.upstreamCount, 2);
  assert.equal(m.wa, 'true_155500011112222@lid_MSG2');
  assert.equal(m.status, 'sent');
});

test('already-stuck legacy request-conflict message recovers cleanly on Retry', async () => {
  const customer = {
    id: 'cmx7x00rrtknn',
    name: '+1 (939) 419-1073',
    phone: '+1 (939) 419-1073',
    waChat: '132225047736555@lid',
    account: 'amwufpyreymjm',
  };
  const stuck = {
    id: 'mmx7x9bleoadq',
    side: 'out',
    text: 'Hi! Delivery update.',
    time: '03:02',
    at: 1796324552000,
    request: 'rmx7x97s1s7uz',
    wa: 'true_132225047736555@lid_3EB0A20988D51436A156F1',
    status: 'failed',
    error: 'request-conflict',
  };
  const h = makeHarness(customer, [stuck], (body) => {
    // Reject the old requestId as if the server already holds a conflicting @c.us row.
    if (body.requestId === 'rmx7x97s1s7uz') return { status: 409, body: { error: 'request-conflict' } };
    return { status: 200, body: { messageId: 'true_132225047736555@lid_NEWOK', timestamp: 1796325000000 } };
  });
  const c = h.data.customers[0];
  const m = h.data.messages[c.id][0];

  assert.equal(h.openwaPrepareResend(m), true);
  assert.equal(m.error, undefined);
  assert.equal(m.wa, undefined);
  await h.openwaDeliver(c, m);

  assert.equal(m.status, 'sent');
  assert.equal(m.wa, 'true_132225047736555@lid_NEWOK');
  assert.equal(m.error, undefined);
});

test('unknown outcome preserves original requestId and locked @c.us target even after c.waChat upgrades to @lid', async () => {
  const customer = {
    id: 'c2',
    name: 'Bob',
    phone: '+14695550202',
    waChat: '14695550202@c.us',
    account: 'acc1',
  };
  const msg = {
    id: 'm2',
    side: 'out',
    text: 'Hello Bob',
    time: '03:02',
    at: 1796324547000,
    request: 'r-sticky-1',
    status: 'sending',
  };
  const calls = [];
  const h = makeHarness(customer, [msg], (body, n) => {
    calls.push({ to: body.to, requestId: body.requestId });
    if (n === 1) return { status: 409, body: { error: 'outcome-unknown' } };
    return { status: 200, body: { messageId: 'true_199988877766655@lid_DEDUP1', timestamp: 1796324560000 } };
  });
  const c = h.data.customers[0];
  const m = h.data.messages[c.id][0];

  // 1. First attempt ends in outcome-unknown; message keeps m.to = @c.us.
  await h.openwaDeliver(c, m);
  assert.equal(m.status, 'unknown');
  assert.equal(m.request, 'r-sticky-1');
  assert.equal(m.to, '14695550202@c.us');

  // 2. Meanwhile another event upgrades c.waChat to @lid.
  c.waChat = '199988877766655@lid';

  // 3. Retry must preserve requestId AND locked @c.us target so server digest matches (no 409 request-conflict).
  assert.equal(h.openwaPrepareResend(m), true);
  assert.equal(m.request, 'r-sticky-1');
  assert.equal(m.to, '14695550202@c.us');
  await h.openwaDeliver(c, m);

  assert.equal(m.status, 'sent');
  assert.equal(m.wa, 'true_199988877766655@lid_DEDUP1');
  assert.equal(m.to, undefined);
  assert.deepEqual(calls, [
    { to: '14695550202@c.us', requestId: 'r-sticky-1' },
    { to: '14695550202@c.us', requestId: 'r-sticky-1' },
  ]);
});

test('media messages are never offered text-only resend and confirmed failures clear sticky request ids', () => {
  const h = makeHarness({ id: 'c3', phone: '+14695550303', account: 'acc1' }, [], () => ({ status: 200, body: {} }));
  const mediaFailed = { id: 'm3', side: 'out', text: '[图片]', type: 'image', file: 'f1.jpg', request: 'r-mat', status: 'failed' };
  const textFailed = { id: 'm4', side: 'out', text: 'Hi', request: 'r-txt', status: 'failed' };
  const textNoReq = { id: 'm5', side: 'out', text: 'From phone', status: 'failed' };
  const unknownNoReq = { id: 'm6', side: 'out', text: 'Lost', status: 'unknown' };

  assert.equal(h.openwaCanResend(mediaFailed), false);
  assert.equal(h.openwaMessageMark(mediaFailed).includes('openwaResend'), false);
  assert.equal(h.openwaCanResend(textFailed), true);
  assert.equal(h.openwaMessageMark(textFailed).includes('openwaResend'), true);
  assert.equal(h.openwaCanResend(textNoReq), true);
  assert.equal(h.openwaCanResend(unknownNoReq), false);

  assert.equal(aiSrc.includes("if (!res.open) { opt.requestId = ''; opt.requestText = ''; }"), true);
  assert.equal(opsSrc.includes('if (!res.open) operationsView.sendReq.delete(reqKey);'), true);
  assert.equal(openwaSrc.includes("if (!open) { item.request = nextId('r'); delete item.to; }"), true);
});
