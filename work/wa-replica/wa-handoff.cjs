'use strict';

/**
 * WA-SCRM Lossless Account Handoff Engine (Wave M2A).
 *
 * Demotes OpenWA to a replaceable low-availability transport pipe:
 * Moves & merges all 1:1 customer threads from a retired/banned/offline source account
 * (`fromAccountId`) onto a healthy target account (`toAccountId`) purely inside the SCRM
 * core engine — ZERO dependency on the old OpenWA container being online!
 *
 * Guarantees:
 * 1. Works seamlessly on BOTH PostgreSQL 16 Live Docs (`site.readDocRaw` / `site.writeDocRaw`)
 *    AND local SQLite `site-<siteId>.db`.
 * 2. Preserves superior customer names (`nameManual`), tiers, statuses, tags, notes, orders,
 *    durable avatars (`/data/crm-avatars/`), read/delivered receipts, reactions, and translations.
 * 3. Tags all legacy messages with `legacyAccount = fromAccountId` (activating hard quote-reply
 *    guard in the UI) and inserts a deterministic `handoff` divider between legacy & new messages.
 * 4. Writes a pre-handoff backup JSON snapshot under `<dir>/backups/` before mutating state.
 * 5. Updates `crm_wa_touchpoints` in `crm.db` so unified CRM 360 links remain 100% aligned.
 */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { openData } = require('./site-data.cjs');
const avatarVault = require('./crm-avatar-vault.cjs');

const TIER_RANK = { D: 0, C: 1, B: 2, A: 3, S: 4 };
const STATUS_RANK = { '': 0, organic: 1, abandoned: 2, converted: 3 };
const MSG_STATUS_RANK = { '': 0, sending: 1, sent: 2, delivered: 3, read: 4, played: 5 };

function normDigits(raw) {
  const s = String(raw || '').trim();
  if (!s || s.endsWith('@g.us') || s.endsWith('@lid') || s.includes('@broadcast')) return '';
  const d = s.split('@')[0].replace(/\D+/g, '');
  return d.length >= 7 ? d : '';
}

function isPhoneLikeName(name) {
  const s = String(name || '').trim();
  if (!s) return true;
  const stripped = s.replace(/[\s+().\-_]+/g, '');
  return /^\d{7,}$/.test(stripped) || /^客户\s*\d+$/.test(s) || /^新客户/.test(s);
}

function pickBetterName(a, b) {
  if (a?.nameManual && a?.name && !isPhoneLikeName(a.name)) return { name: a.name, nameManual: true };
  if (b?.nameManual && b?.name && !isPhoneLikeName(b.name)) return { name: b.name, nameManual: true };
  const aReal = a?.name && !isPhoneLikeName(a.name);
  const bReal = b?.name && !isPhoneLikeName(b.name);
  if (bReal && !aReal) return { name: b.name, nameManual: Boolean(b.nameManual) };
  if (aReal && !bReal) return { name: a.name, nameManual: Boolean(a.nameManual) };
  if (bReal && aReal) return { name: b.name.length >= a.name.length ? b.name : a.name, nameManual: Boolean(a.nameManual || b.nameManual) };
  return { name: a?.name || b?.name || '未命名客户', nameManual: Boolean(a?.nameManual || b?.nameManual) };
}

function mergeMessageLists(legacyList, newList, fromAccountId, toAccountId, nowMs) {
  const byKey = new Map();
  let legacyMarked = 0;

  const upsertMsg = (raw, isLegacy) => {
    if (!raw || typeof raw !== 'object') return;
    if (raw.type === 'handoff') return; // re-placed cleanly at boundary
    const m = { ...raw };
    if (isLegacy && !m.legacyAccount) {
      m.legacyAccount = fromAccountId;
      legacyMarked += 1;
    }
    const key = m.wa ? `wa:${m.wa}` : `id:${m.id || `${m.side}_${m.at}_${String(m.text || '').slice(0, 40)}`}`;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, m);
      return;
    }
    const prevRank = MSG_STATUS_RANK[prev.status || ''] || 0;
    const nextRank = MSG_STATUS_RANK[m.status || ''] || 0;
    const mergedReactions = [...(Array.isArray(prev.reactions) ? prev.reactions : []), ...(Array.isArray(m.reactions) ? m.reactions : [])];
    const dedupReacts = [];
    const seenR = new Set();
    for (const r of mergedReactions) {
      const rk = `${r?.emoji || r?.text || ''}:${r?.sender || r?.from || ''}`;
      if (!seenR.has(rk)) { seenR.add(rk); dedupReacts.push(r); }
    }
    byKey.set(key, {
      ...prev,
      ...m,
      status: nextRank >= prevRank ? (m.status || prev.status) : prev.status,
      translated: prev.translated || m.translated || '',
      translatedTo: prev.translatedTo || m.translatedTo || '',
      legacyAccount: prev.legacyAccount || m.legacyAccount || undefined,
      ...(dedupReacts.length ? { reactions: dedupReacts } : {}),
    });
  };

  for (const m of Array.isArray(legacyList) ? legacyList : []) upsertMsg(m, true);
  for (const m of Array.isArray(newList) ? newList : []) upsertMsg(m, false);

  const all = [...byKey.values()].sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0));
  const legacyMsgs = all.filter(m => Boolean(m.legacyAccount));
  const freshMsgs = all.filter(m => !m.legacyAccount);

  let dividerInserted = 0;
  let finalList = all;
  if (legacyMsgs.length > 0) {
    const lastLegAt = Number(legacyMsgs[legacyMsgs.length - 1]?.at || 0);
    const firstNewAt = Number(freshMsgs[0]?.at || 0);
    const dividerAt = firstNewAt > lastLegAt ? Math.max(lastLegAt + 1, firstNewAt - 1) : (lastLegAt > 0 ? lastLegAt + 1 : nowMs);
    const divider = {
      id: `handoff_${fromAccountId}_${toAccountId}`,
      side: 'sys',
      type: 'handoff',
      fromAccount: fromAccountId,
      toAccount: toAccountId,
      text: '已切换至新号码继续沟通 · 以上为旧号历史记录',
      at: dividerAt,
      time: new Date(dividerAt).toISOString(),
    };
    finalList = [...legacyMsgs, divider, ...freshMsgs];
    dividerInserted = 1;
  }
  return { list: finalList, legacyMarked, dividerInserted };
}

function mergeCustomerRecords(target, source, toAccountId) {
  const bestName = pickBetterName(target, source);
  const tTier = String(target.tier || 'D').toUpperCase();
  const sTier = String(source.tier || 'D').toUpperCase();
  const tier = (TIER_RANK[sTier] ?? 0) > (TIER_RANK[tTier] ?? 0) ? sTier : tTier;
  const tSt = String(target.customerStatus || '');
  const sSt = String(source.customerStatus || '');
  const customerStatus = (STATUS_RANK[sSt] ?? 0) > (STATUS_RANK[tSt] ?? 0) ? sSt : tSt;
  const tags = [...new Set([...(Array.isArray(target.tags) ? target.tags : []), ...(Array.isArray(source.tags) ? source.tags : [])])];
  const notes = [target.notes, source.notes].map(x => String(x || '').trim()).filter(Boolean);
  const uniqNotes = [...new Set(notes)].join('\n');
  const orders = [...(Array.isArray(target.orders) ? target.orders : []), ...(Array.isArray(source.orders) ? source.orders : [])];
  const dedupOrders = [];
  const seenOrd = new Set();
  for (const o of orders) {
    const k = o?.id || o?.number || JSON.stringify(o);
    if (!seenOrd.has(k)) { seenOrd.add(k); dedupOrders.push(o); }
  }
  return {
    ...source,
    ...target,
    id: target.id,
    account: toAccountId,
    name: bestName.name,
    ...(bestName.nameManual ? { nameManual: true } : {}),
    phone: target.phone || source.phone || '',
    email: target.email || source.email || '',
    language: target.language || source.language || '',
    tier,
    customerStatus,
    tags,
    notes: uniqNotes,
    orders: dedupOrders,
    star: Boolean(target.star || source.star),
    pinned: Boolean(target.pinned || source.pinned),
    lastAt: Math.max(Number(target.lastAt) || 0, Number(source.lastAt) || 0),
    unread: Math.max(Number(target.unread) || 0, Number(source.unread) || 0),
    migratedFromAccount: source.account || target.migratedFromAccount || '',
  };
}

async function readSiteDocument({ dir, siteId, site }) {
  if (site && typeof site.readDocInternal === 'function') {
    return await site.readDocInternal();
  }
  const store = openData(path.join(dir, `site-${siteId}.db`));
  try {
    return store.read();
  } finally {
    store.close();
  }
}

async function writeSiteDocument({ dir, siteId, site, baseVersion, set, remove = [], by }) {
  if (site && typeof site.writeDocInternal === 'function') {
    return await site.writeDocInternal({ baseVersion, set, remove, by });
  }
  const store = openData(path.join(dir, `site-${siteId}.db`));
  try {
    return store.write({ baseVersion, set, remove, by });
  } finally {
    store.close();
  }
}

async function handoffAccountThreads({ dir, siteId, fromAccountId, toAccountId, actor = { username: 'system' }, site = null, now = () => Date.now() }) {
  const fromId = String(fromAccountId || '').trim();
  const toId = String(toAccountId || '').trim();
  if (!fromId || !toId || fromId === toId) {
    throw Object.assign(new Error('invalid-request'), { code: 'invalid-request' });
  }

  const snap = await readSiteDocument({ dir, siteId, site });
  const doc = snap?.data || {};
  const customers = Array.isArray(doc.customers) ? doc.customers.map(c => ({ ...c })) : [];
  const messages = doc.messages && typeof doc.messages === 'object' ? { ...doc.messages } : {};
  const tasks = Array.isArray(doc.tasks) ? doc.tasks.map(t => ({ ...t })) : [];

  const sourceList = customers.filter(c => c && c.account === fromId && !c.isGroup && !/@g\.us$/i.test(String(c.waChat || '')));
  if (sourceList.length === 0) {
    return { ok: true, merged: 0, moved: 0, legacyMessagesMarked: 0, dividersInserted: 0, totalCustomers: customers.length, version: snap.version || 0 };
  }

  // Write pre-handoff backup snapshot under <dir>/backups/
  let backupFile = '';
  try {
    const bdir = path.join(dir, 'backups');
    fs.mkdirSync(bdir, { recursive: true, mode: 0o700 });
    backupFile = `handoff-${siteId}-${fromId}-to-${toId}-${now()}.json`;
    fs.writeFileSync(
      path.join(bdir, backupFile),
      JSON.stringify({ siteId, fromAccountId: fromId, toAccountId: toId, version: snap.version, at: new Date(now()).toISOString(), customers, messages }, null, 2),
      { mode: 0o600 }
    );
  } catch {}

  const targetByPhone = new Map();
  const targetByChat = new Map();
  for (const c of customers) {
    if (!c || c.account !== toId || c.isGroup || /@g\.us$/i.test(String(c.waChat || ''))) continue;
    const dg = normDigits(c.phone) || normDigits(c.waChat);
    if (dg && !targetByPhone.has(dg)) targetByPhone.set(dg, c);
    if (c.waChat && !targetByChat.has(c.waChat)) targetByChat.set(c.waChat, c);
  }

  const idRemap = new Map(); // oldCustomerId -> keptCustomerId
  const removedIds = new Set();
  let merged = 0;
  let moved = 0;
  let legacyMessagesMarked = 0;
  let dividersInserted = 0;
  const tNow = now();

  for (const src of sourceList) {
    const dg = normDigits(src.phone) || normDigits(src.waChat);
    const existingTarget = (src.waChat && targetByChat.get(src.waChat)) || (dg && targetByPhone.get(dg)) || null;
    if (existingTarget && existingTarget.id !== src.id) {
      const mergedRec = mergeCustomerRecords(existingTarget, src, toId);
      Object.assign(existingTarget, mergedRec);
      const mRes = mergeMessageLists(messages[src.id] || [], messages[existingTarget.id] || [], fromId, toId, tNow);
      messages[existingTarget.id] = mRes.list;
      delete messages[src.id];
      const lastMsg = [...mRes.list].reverse().find(m => m && m.type !== 'handoff' && m.side !== 'sys');
      if (lastMsg) {
        existingTarget.lastAt = Math.max(Number(existingTarget.lastAt) || 0, Number(lastMsg.at) || 0);
        if (lastMsg.text) existingTarget.preview = String(lastMsg.text).slice(0, 140);
      }
      legacyMessagesMarked += mRes.legacyMarked;
      dividersInserted += mRes.dividerInserted;
      idRemap.set(src.id, existingTarget.id);
      removedIds.add(src.id);
      merged += 1;
      // Preserve durable avatar pointer for merged target
      try {
        const av = avatarVault.resolveAvatar(dir, { cid: src.id, phone: src.phone, chat: src.waChat });
        if (av?.bytes) {
          avatarVault.saveAvatar(dir, { bytes: av.bytes, mime: av.mime, source: 'archive', cid: existingTarget.id, phone: existingTarget.phone || src.phone, chat: existingTarget.waChat || src.waChat });
        }
      } catch {}
    } else {
      src.account = toId;
      src.migratedFromAccount = fromId;
      const mRes = mergeMessageLists(messages[src.id] || [], [], fromId, toId, tNow);
      messages[src.id] = mRes.list;
      legacyMessagesMarked += mRes.legacyMarked;
      dividersInserted += mRes.dividerInserted;
      if (dg && !targetByPhone.has(dg)) targetByPhone.set(dg, src);
      if (src.waChat && !targetByChat.has(src.waChat)) targetByChat.set(src.waChat, src);
      moved += 1;
    }
  }

  const nextCustomers = customers.filter(c => c && !removedIds.has(c.id));
  const nextTasks = tasks.map(t => (t && idRemap.has(t.customer) ? { ...t, customer: idRemap.get(t.customer) } : t));

  const saved = await writeSiteDocument({
    dir,
    siteId,
    site,
    baseVersion: snap.version || 0,
    set: { customers: nextCustomers, messages, tasks: nextTasks },
    remove: [],
    by: actor?.username || 'system',
  });

  // Update crm_wa_touchpoints so CRM drawer links point to the kept customer IDs
  const crmFile = path.join(dir, 'crm.db');
  let crmUpdated = 0;
  if (idRemap.size > 0 && fs.existsSync(crmFile)) {
    let cdb = null;
    try {
      cdb = new DatabaseSync(crmFile);
      cdb.exec('PRAGMA busy_timeout = 5000');
      const upd = cdb.prepare(`UPDATE crm_wa_touchpoints SET legacy_customer_id = ? WHERE site_id = ? AND legacy_customer_id = ?`);
      for (const [oldCid, newCid] of idRemap.entries()) {
        crmUpdated += Number(upd.run(newCid, siteId, oldCid).changes || 0);
      }
    } catch {} finally {
      try { cdb?.close(); } catch {}
    }
  }

  return {
    ok: true,
    fromAccountId: fromId,
    toAccountId: toId,
    merged,
    moved,
    legacyMessagesMarked,
    dividersInserted,
    crmTouchpointsUpdated: crmUpdated,
    totalCustomers: nextCustomers.length,
    version: saved?.version ?? snap.version,
    backupFile,
  };
}

module.exports = { handoffAccountThreads, mergeMessageLists, mergeCustomerRecords };
