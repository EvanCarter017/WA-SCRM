const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, 'fidelity-openwa.js'), 'utf8');

function extractSlice(startMarker, endMarker) {
  const s = src.indexOf(startMarker);
  assert(s !== -1, `Missing start marker: ${startMarker}`);
  const e = src.indexOf(endMarker, s);
  assert(e !== -1, `Missing end marker: ${endMarker}`);
  return src.slice(s, e);
}

// Extract the real dedup/merge/apply functions directly from fidelity-openwa.js so tests
// verify the exact shipped implementation rather than a reimplementation.
const dedupCode = extractSlice(
  '  function openwaNewCustomer(a, e) {',
  '  // Draws the page again after the feed changed the data, without disturbing what is being typed.'
);

function makeHarness(initialCustomers = [], initialMessages = {}, accountId = 'acc1') {
  let idSeq = 0;
  const data = {
    accounts: [{ id: accountId, name: 'VialCove', country: 'US', state: 'online', number: '+13032461035' }],
    customers: initialCustomers.map(c => ({ ...c })),
    messages: Object.fromEntries(Object.entries(initialMessages).map(([k, v]) => [k, v.map(m => ({ ...m }))])),
    tasks: [],
    activities: {},
    chatArchives: [],
  };
  const ui = { persona: 'mango', view: 'inbox', customer: initialCustomers[0]?.id || '', drafts: {} };
  const openwaFiles = new Map();
  const sandbox = {
    data,
    ui,
    openwaFiles,
    openwaPairing: null,
    openwaMediaText: { image: '[图片]', video: '[视频]', audio: '[语音]', document: '[文件]' },
    document: { hasFocus: () => false },
    fidPhoneDigits: p => String(p || '').replace(/\D/g, ''),
    initial: name => String(name || '').trim().slice(0, 1) || '客',
    nextId: prefix => `${prefix}${++idSeq}`,
    conversationMessages: c => (data.messages[c.id] ??= []),
    openwaLastRealMessage: list => [...(list || [])].reverse().find(m => m && m.type !== 'handoff') || null,
    aiExplicitLanguage: c => c?.language || '',
    aiTransferCandidates: () => {},
    aiSendingCandidateInfo: () => null,
    aiTranslateInbound: () => {},
    openwaSetState: () => false,
    openwaPoll: () => {},
    openwaApplyAdReferral: () => {},
    openwaIsOpenVisibleChat: () => false,
    openwaClock: () => '16:04',
    openwaSnippet: () => '',
    lcIsClosed: () => false,
    lcReopenEngagement: () => {},
    lcLog: () => {},
    aiMarkCandidatesStale: () => {},
    aiClearCandidates: () => {},
    openwaFocusCustomer: () => {},
    toast: () => {},
    clearTimeout: () => {},
    window: { WA_NOTIFY: null },
  };
  vm.runInNewContext(
    `${dedupCode}\nthis.__exports = { openwaChatFromMessageId, openwaUnresolvedChat, openwaLearnChatFromSend, openwaJoin, openwaTwinRank, openwaJoinTwins, openwaApply };`,
    sandbox,
    { filename: 'fidelity-openwa-dedup-slice.js' }
  );
  return { data, ui, ...sandbox.__exports };
}

test('openwaJoinTwins merges manual @c.us customer with @lid WhatsApp duplicate losslessly (site-mango regression)', () => {
  const manual = {
    id: 'cmx5u8zvdczmg',
    name: 'Joshua Warden',
    phone: '+1 (432) 416-4408',
    waChat: '14324164408@c.us',
    account: 'amwu9dkddr850',
    source: 'Facebook 广告',
    clientType: '新增线索-补录',
    createdAt: '2026-12-02T08:02:46.297Z',
    tags: ['tagmx5u98t4zgm9'],
    engagement: 'open',
  };
  const autoDup = {
    id: 'cmx5ubgapzpm2',
    name: 'WhatsApp 客户',
    phone: '+14324164408',
    waChat: '159477168890084@lid',
    account: 'amwu9dkddr850',
    source: '未知来源',
    clientType: '新增线索-实时',
    createdAt: '2026-12-02T08:04:40.897Z',
    tags: [],
    engagement: 'open',
  };
  const msgId = 'true_159477168890084@lid_3EB0A05E2398B538EFFFBC';
  const h = makeHarness(
    [autoDup, manual],
    {
      cmx5u8zvdczmg: [{ id: 'm1', side: 'out', text: 'Hi cart', wa: msgId, status: 'sent', at: 1796198682000 }],
      cmx5ubgapzpm2: [{ id: 'm2', side: 'out', text: 'Hi cart', wa: msgId, status: 'delivered', at: 1796198682000 }],
    },
    'amwu9dkddr850'
  );
  h.ui.customer = 'cmx5ubgapzpm2';

  const joined = h.openwaJoinTwins();
  assert.equal(joined, true);
  assert.equal(h.data.customers.length, 1);
  const kept = h.data.customers[0];
  assert.equal(kept.id, 'cmx5u8zvdczmg');
  assert.equal(kept.name, 'Joshua Warden');
  assert.equal(kept.waChat, '159477168890084@lid');
  assert.equal(kept.source, 'Facebook 广告');
  assert.deepEqual([...kept.tags], ['tagmx5u98t4zgm9']);
  assert.equal(h.ui.customer, 'cmx5u8zvdczmg');
  assert.equal(h.data.messages.cmx5ubgapzpm2, undefined);
  assert.equal(h.data.messages.cmx5u8zvdczmg.length, 1);
  assert.equal(h.data.messages.cmx5u8zvdczmg[0].status, 'delivered');
});

test('openwaLearnChatFromSend upgrades @c.us to @lid immediately from send messageId and prevents duplicate on webhook echo', () => {
  const manual = {
    id: 'c1',
    name: 'Joshua Warden',
    phone: '+1 (432) 416-4408',
    waChat: '14324164408@c.us',
    account: 'acc1',
    source: 'Facebook 广告',
    clientType: '新增线索-补录',
    tags: [],
    engagement: 'open',
  };
  const msgId = 'true_159477168890084@lid_3EB0A05E2398B538EFFFBC';
  const h = makeHarness([manual], {
    c1: [{ id: 'm1', side: 'out', text: 'Hi cart', wa: msgId, status: 'sent', at: 1796198682000 }],
  });

  const upgraded = h.openwaLearnChatFromSend(h.data.customers[0], msgId);
  assert.equal(upgraded, true);
  assert.equal(h.data.customers[0].waChat, '159477168890084@lid');

  // Subsequent webhook echo under @lid updates receipt in-place without creating a duplicate customer
  const changed = h.openwaApply({
    kind: 'message',
    account: 'acc1',
    chat: '159477168890084@lid',
    phone: '14324164408',
    id: msgId,
    fromMe: true,
    type: 'text',
    text: 'Hi cart',
    status: 'delivered',
    at: 1796198682000,
  });
  assert.equal(changed, true);
  assert.equal(h.data.customers.length, 1);
  assert.equal(h.data.messages.c1.length, 1);
  assert.equal(h.data.messages.c1[0].status, 'delivered');
});

test('openwaApply matches @c.us manual customer when @lid fromMe echo arrives before send response (even without e.phone)', () => {
  const manual = {
    id: 'c1',
    name: 'Maria Lopez',
    phone: '+1 (787) 674-4579',
    waChat: '17876744579@c.us',
    account: 'acc1',
    source: '独立站',
    clientType: '独立站跳转建档',
    tags: [],
    engagement: 'open',
  };
  const h = makeHarness([manual], {
    c1: [{ id: 'm1', side: 'out', text: 'Hola Maria!', status: 'sending', at: 1796198700000 }],
  });

  const msgId = 'true_998877665544332@lid_3EB0AAAA1111';
  const changed = h.openwaApply({
    kind: 'message',
    account: 'acc1',
    chat: '998877665544332@lid',
    phone: '',
    id: msgId,
    fromMe: true,
    type: 'text',
    text: 'Hola Maria!',
    status: 'sent',
    at: 1796198701000,
  });

  assert.equal(changed, true);
  assert.equal(h.data.customers.length, 1);
  assert.equal(h.data.customers[0].waChat, '998877665544332@lid');
  assert.equal(h.data.messages.c1.length, 1);
  assert.equal(h.data.messages.c1[0].wa, msgId);
  assert.equal(h.data.messages.c1[0].status, 'sent');
});

test('multi-account records stay separate and existing @lid never downgrades to @c.us', () => {
  const cAcc1 = {
    id: 'c1',
    name: 'Buyer One',
    phone: '+14324164408',
    waChat: '159477168890084@lid',
    account: 'acc1',
    source: '独立站',
    tags: [],
    engagement: 'open',
  };
  const cAcc2 = {
    id: 'c2',
    name: 'Buyer One',
    phone: '+14324164408',
    waChat: '14324164408@c.us',
    account: 'acc2',
    source: '独立站',
    tags: [],
    engagement: 'open',
  };
  const h = makeHarness([cAcc1, cAcc2], { c1: [], c2: [] }, 'acc1');
  h.data.accounts.push({ id: 'acc2', name: 'Shop2', country: 'US', state: 'online' });

  // Different accounts must NOT be merged
  assert.equal(h.openwaJoinTwins(), false);
  assert.equal(h.data.customers.length, 2);

  // Incoming @c.us event for same phone on acc1 matches existing @lid customer and keeps @lid intact
  const changed = h.openwaApply({
    kind: 'message',
    account: 'acc1',
    chat: '14324164408@c.us',
    phone: '14324164408',
    id: 'false_14324164408@c.us_ABC123',
    fromMe: false,
    type: 'text',
    text: 'Hello',
    at: 1796198800000,
  });
  assert.equal(changed, true);
  assert.equal(h.data.customers.length, 2);
  assert.equal(h.data.customers.find(x => x.id === 'c1').waChat, '159477168890084@lid');
  assert.equal(h.data.messages.c1.length, 1);
});

test('group chats stay isolated from 1:1 customers, preserve speaker metadata, and sync group subject names', () => {
  const person = {
    id: 'c1',
    name: 'Alice Buyer',
    phone: '+15550001111',
    waChat: '15550001111@c.us',
    account: 'acc1',
    source: '独立站',
    tags: [],
    engagement: 'open',
  };
  const translated = [];
  const h = makeHarness([person], { c1: [] }, 'acc1');
  // Re-run with a spy on aiTranslateInbound via fresh harness
  const grpChat = '120363012345678901@g.us';

  // Live group message arrives before sync.chat: creates group with empty phone and speaker metadata; never matches Alice by phone
  const c1 = h.openwaApply({
    kind: 'message',
    account: 'acc1',
    chat: grpChat,
    isGroup: true,
    id: `false_${grpChat}_M1`,
    fromMe: false,
    type: 'text',
    text: 'Please quote 500 units',
    senderName: 'Alice',
    senderPhone: '15550001111',
    author: '15550001111@c.us',
    phone: '',
    name: '',
    at: 1796199000000,
  });
  assert.equal(c1, true);
  assert.equal(h.data.customers.length, 2);
  const grp = h.data.customers.find(x => x.waChat === grpChat);
  assert.ok(grp);
  assert.equal(grp.isGroup, true);
  assert.equal(grp.phone, '');
  assert.equal(grp.name, 'WhatsApp 群聊');
  assert.equal(grp.source, 'WhatsApp 群聊');
  assert.equal(grp.needsFirstReply, undefined);
  assert.equal(h.data.messages[grp.id].length, 1);
  assert.equal(h.data.messages[grp.id][0].senderName, 'Alice');
  assert.equal(h.data.messages[grp.id][0].senderPhone, '15550001111');
  assert.equal(h.data.messages[grp.id][0].author, '15550001111@c.us');

  // sync.chat updates the real WhatsApp group subject when not manually renamed
  const c2 = h.openwaApply({
    kind: 'chat',
    account: 'acc1',
    chat: grpChat,
    isGroup: true,
    name: 'VIP Wholesale Group',
    phone: '',
    unread: 2,
    at: 1796199001000,
  });
  assert.equal(c2, true);
  assert.equal(grp.name, 'VIP Wholesale Group');
  assert.equal(grp.waName, 'VIP Wholesale Group');
  assert.equal(grp.phone, '');

  // Manual local rename is preserved on subsequent sync.chat updates
  grp.name = '核心代理群';
  grp.nameManual = true;
  h.openwaApply({
    kind: 'chat',
    account: 'acc1',
    chat: grpChat,
    isGroup: true,
    name: 'VIP Wholesale Group Renamed',
    phone: '',
    unread: 0,
    at: 1796199002000,
  });
  assert.equal(grp.name, '核心代理群');
  assert.equal(grp.waName, 'VIP Wholesale Group Renamed');

  // openwaJoinTwins never merges a group with a 1:1 customer
  assert.equal(h.openwaJoinTwins(), false);
  assert.equal(h.data.customers.length, 2);
  assert.equal(translated.length, 0);
});

test('standalone 1:1 sync.chat never auto-creates a 0-message customer, but pending metadata hydrates when a real message follows', () => {
  const h = makeHarness([], {}, 'acc1');
  const lid = '19701472285181@lid';

  // 1. Standalone 1:1 sync.chat (e.g. empty shell) must NOT create any customer in inbox
  const ghostChanged = h.openwaApply({
    kind: 'chat',
    account: 'acc1',
    chat: lid,
    name: 'Ghost Contact',
    phone: '18105550493',
    unread: 0,
    at: 1796830675000,
  });
  assert.equal(ghostChanged, false);
  assert.equal(h.data.customers.length, 0);

  // 2. Real chat catch-up: sync.chat followed by sync.message (fromMe=true, no phone/name on message)
  // creates the customer on the message AND inherits phone, name, unread, pinned, archived from sync.chat.
  const realLid = '222333444555666@lid';
  const preChanged = h.openwaApply({
    kind: 'chat',
    account: 'acc1',
    chat: realLid,
    name: 'Ana Saved',
    phone: '34600111222',
    unread: 2,
    pinned: true,
    archived: true,
    at: 1796830700000,
  });
  assert.equal(preChanged, false);
  assert.equal(h.data.customers.length, 0);

  const msgChanged = h.openwaApply({
    kind: 'message',
    account: 'acc1',
    chat: realLid,
    id: `true_${realLid}_H1`,
    fromMe: true,
    history: true,
    type: 'text',
    text: 'Hello Ana',
    name: '',
    phone: '',
    at: 1796830701000,
  });
  assert.equal(msgChanged, true);
  assert.equal(h.data.customers.length, 1);
  const ana = h.data.customers[0];
  assert.equal(ana.waChat, realLid);
  assert.equal(ana.phone, '+34600111222');
  assert.equal(ana.name, 'Ana Saved');
  assert.equal(ana.waName, 'Ana Saved');
  assert.equal(ana.pinned, true);
  assert.equal(ana.archived, true);
  assert.equal(ana.unread, 2);
  assert.equal(h.data.messages[ana.id].length, 1);

  // 3. Subsequent sync.chat for an already-existing 1:1 customer still updates flags in-place
  const flagChanged = h.openwaApply({
    kind: 'chat',
    account: 'acc1',
    chat: realLid,
    name: 'Ana Saved',
    phone: '34600111222',
    unread: 0,
    pinned: false,
    archived: false,
    at: 1796830710000,
  });
  assert.equal(flagChanged, true);
  assert.equal(ana.pinned, undefined);
  assert.equal(ana.archived, undefined);
  assert.equal(ana.unread, 0);
});
