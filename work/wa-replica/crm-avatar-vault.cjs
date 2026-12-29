'use strict';

/**
 * Durable SCRM Customer Avatar Vault (<dir>/crm-avatars/).
 *
 * Architectural principle: OpenWA is a low-availability transport pipe; SCRM owns customer assets.
 * - Content-addressed immutable image blobs (`blob-<sha256>.bin`) deduplicated across accounts & sites.
 * - Identity pointer files (`ptr-<sha256(kind\nkey)>.json`) keyed by CRM customerId, normalized phone
 *   digits, and WhatsApp JID (@lid / @c.us / @g.us).
 * - Precedence: `manual` (user-uploaded in SCRM) > `openwa` / `archive` (auto-captured from pipe).
 * - Monotonic never-delete: OpenWA returning `none` / timeout / privacy-hidden NEVER deletes an
 *   already-captured avatar blob or pointer.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const MAX_AVATAR_BYTES = 1024 * 1024; // 1 MiB
const VAULT_SUBDIR = 'crm-avatars';

function detectImageMime(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  const head = bytes.subarray(0, 12).toString('latin1');
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'image/gif';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function vaultDirOf(dir) {
  return path.join(dir, VAULT_SUBDIR);
}

function pointerFile(vDir, kind, normKey) {
  const hash = crypto.createHash('sha256').update(`${kind}\n${normKey}`).digest('hex');
  return path.join(vDir, `ptr-${hash}.json`);
}

function blobFile(vDir, sha) {
  return path.join(vDir, `blob-${sha}.bin`);
}

function writeFileAtomic(filePath, data) {
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function normDigits(raw) {
  const d = String(raw || '').replace(/\D+/g, '');
  return d.length >= 7 && d.length <= 16 ? d : '';
}

function normChat(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s || s === 'status@broadcast' || !/^[a-z0-9._-]+@(?:c\.us|lid|g\.us|s\.whatsapp\.net)$/.test(s)) return '';
  return s;
}

function normalizeKeyList(input = {}) {
  const out = [];
  const seen = new Set();
  const push = (kind, value) => {
    if (!value) return;
    const tag = `${kind}:${value}`;
    if (seen.has(tag)) return;
    seen.add(tag);
    out.push({ kind, value });
  };
  const cids = [input.customerId, ...(Array.isArray(input.customerIds) ? input.customerIds : [])];
  for (const raw of cids) {
    const c = String(raw || '').trim();
    if (c && /^[A-Za-z0-9_.:-]{2,80}$/.test(c)) push('cid', c);
  }
  const phones = [input.phone, ...(Array.isArray(input.phones) ? input.phones : [])];
  for (const raw of phones) {
    const d = normDigits(raw);
    if (d) {
      push('phone', d);
      push('chat', `${d}@c.us`);
    }
  }
  const chats = [input.chat, ...(Array.isArray(input.chats) ? input.chats : [])];
  for (const raw of chats) {
    const ch = normChat(raw);
    if (!ch) continue;
    push('chat', ch);
    const m = /^([0-9]{7,16})@(?:c\.us|s\.whatsapp\.net)$/.exec(ch);
    if (m) push('phone', m[1]);
  }
  return out;
}

function expandKeysFromCrmDb(dir, initialKeys) {
  if (!dir || !initialKeys.length) return initialKeys;
  const crmPath = path.join(dir, 'crm.db');
  if (!fs.existsSync(crmPath)) return initialKeys;
  let db = null;
  try {
    db = new DatabaseSync(crmPath, { open: true, readOnly: true });
    db.exec('PRAGMA busy_timeout = 1500');
    const cids = new Set();
    for (const k of initialKeys) {
      if (k.kind === 'cid') cids.add(k.value);
      else if (k.kind === 'phone') {
        const rows = db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'phone' AND normalized_value IN (?, ?)`).all(`+${k.value}`, k.value);
        for (const r of rows) if (r?.customer_id) cids.add(r.customer_id);
      } else if (k.kind === 'chat') {
        if (k.value.endsWith('@g.us')) continue;
        const tp = db.prepare(`SELECT customer_id FROM crm_wa_touchpoints WHERE lower(wa_chat_id) = ? LIMIT 4`).all(k.value);
        for (const r of tp) if (r?.customer_id) cids.add(r.customer_id);
        if (k.value.endsWith('@lid')) {
          const lr = db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'wa_lid' AND lower(normalized_value) = ? LIMIT 4`).all(k.value);
          for (const r of lr) if (r?.customer_id) cids.add(r.customer_id);
        }
      }
    }
    if (!cids.size) return initialKeys;

    // Expand cluster via crm_identity_links (undirected BFS, max 20 nodes)
    const visited = new Set(cids);
    const queue = [...cids];
    while (queue.length && visited.size < 20) {
      const cur = queue.shift();
      const links = db.prepare(`SELECT primary_customer_id AS a, linked_customer_id AS b FROM crm_identity_links WHERE (primary_customer_id = ? OR linked_customer_id = ?) AND unlinked_at IS NULL`).all(cur, cur);
      for (const l of links) {
        for (const next of [l.a, l.b]) {
          if (next && !visited.has(next)) {
            visited.add(next);
            queue.push(next);
          }
        }
      }
    }
    const memberIds = [...visited];
    const ph = memberIds.map(() => '?').join(', ');
    const extraPhones = [];
    const extraChats = [];
    for (const r of db.prepare(`SELECT primary_phone FROM crm_customers WHERE id IN (${ph})`).all(...memberIds)) {
      if (r?.primary_phone) extraPhones.push(r.primary_phone);
    }
    for (const r of db.prepare(`SELECT kind, normalized_value FROM crm_customer_identities WHERE customer_id IN (${ph}) AND kind IN ('phone', 'wa_lid')`).all(...memberIds)) {
      if (r.kind === 'phone') extraPhones.push(r.normalized_value);
      else if (r.kind === 'wa_lid') extraChats.push(r.normalized_value);
    }
    for (const r of db.prepare(`SELECT wa_chat_id FROM crm_wa_touchpoints WHERE customer_id IN (${ph}) AND wa_chat_id IS NOT NULL AND wa_chat_id != ''`).all(...memberIds)) {
      extraChats.push(r.wa_chat_id);
    }

    return normalizeKeyList({
      customerIds: [...initialKeys.filter((k) => k.kind === 'cid').map((k) => k.value), ...memberIds],
      phones: [...initialKeys.filter((k) => k.kind === 'phone').map((k) => k.value), ...extraPhones],
      chats: [...initialKeys.filter((k) => k.kind === 'chat').map((k) => k.value), ...extraChats],
    });
  } catch {
    return initialKeys;
  } finally {
    try { db?.close?.(); } catch {}
  }
}

function readPointer(vDir, kind, value) {
  try {
    const raw = fs.readFileSync(pointerFile(vDir, kind, value), 'utf8');
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object' || !/^[a-f0-9]{64}$/.test(String(obj.sha || ''))) return null;
    return obj;
  } catch {
    return null;
  }
}

function readBlob(vDir, sha) {
  if (!/^[a-f0-9]{64}$/.test(String(sha || ''))) return null;
  try {
    const bytes = fs.readFileSync(blobFile(vDir, sha));
    const mime = detectImageMime(bytes);
    if (!mime || bytes.length > MAX_AVATAR_BYTES) return null;
    return { bytes, mime };
  } catch {
    return null;
  }
}

/**
 * Persists a validated image into the durable customer avatar vault.
 * - Never overwrites an existing `manual` avatar when `source !== 'manual'`.
 * - Safe to call repeatedly (idempotent content-addressed blob).
 */
function saveAvatar(dir, rawKeys, { bytes, source = 'openwa', by = '', now = Date.now(), expandCrm = true } = {}) {
  if (!dir || !Buffer.isBuffer(bytes) || !bytes.length) return null;
  if (bytes.length > MAX_AVATAR_BYTES) {
    throw Object.assign(new Error('avatar-too-large'), { code: 'too-long', status: 413 });
  }
  const mime = detectImageMime(bytes);
  if (!mime) {
    throw Object.assign(new Error('not-image'), { code: 'not-image', status: 415 });
  }
  let keys = normalizeKeyList(rawKeys);
  if (expandCrm && keys.length) keys = expandKeysFromCrmDb(dir, keys);
  if (!keys.length) return null;

  const vDir = vaultDirOf(dir);
  fs.mkdirSync(vDir, { recursive: true, mode: 0o700 });
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  const bPath = blobFile(vDir, sha);
  if (!fs.existsSync(bPath)) writeFileAtomic(bPath, bytes);

  const isManual = source === 'manual';
  const updatedAt = new Date(Number(now) || Date.now()).toISOString();
  let keysWritten = 0;
  for (const { kind, value } of keys) {
    const existing = readPointer(vDir, kind, value);
    if (!isManual && existing?.source === 'manual') continue;
    if (existing && existing.sha === sha && existing.source === source) continue;
    const ptr = {
      sha,
      mime,
      source,
      updatedAt,
      ...(by ? { by: String(by).slice(0, 60) } : {}),
    };
    writeFileAtomic(pointerFile(vDir, kind, value), JSON.stringify(ptr));
    keysWritten += 1;
  }
  return { sha, mime, size: bytes.length, source, updatedAt, keysWritten };
}

/**
 * Looks up the best durable avatar for any combination of customerId / phone / waChat.
 * Always prefers `source === 'manual'` over pipe-captured avatars.
 */
function lookupAvatar(dir, rawKeys, { manualOnly = false, expandCrm = true } = {}) {
  if (!dir) return null;
  const vDir = vaultDirOf(dir);
  if (!fs.existsSync(vDir)) return null;
  let keys = normalizeKeyList(rawKeys);
  if (expandCrm && keys.length) keys = expandKeysFromCrmDb(dir, keys);
  if (!keys.length) return null;

  let bestManual = null;
  let bestAuto = null;
  for (const { kind, value } of keys) {
    const ptr = readPointer(vDir, kind, value);
    if (!ptr) continue;
    const ts = Date.parse(ptr.updatedAt || '') || 0;
    if (ptr.source === 'manual') {
      if (!bestManual || ts >= bestManual.ts) bestManual = { ptr, ts };
    } else if (!manualOnly) {
      if (!bestAuto || ts >= bestAuto.ts) bestAuto = { ptr, ts };
    }
  }
  for (const pick of [bestManual, bestAuto]) {
    if (!pick) continue;
    const blob = readBlob(vDir, pick.ptr.sha);
    if (blob) {
      return {
        bytes: blob.bytes,
        mime: blob.mime,
        sha: pick.ptr.sha,
        source: pick.ptr.source,
        updatedAt: pick.ptr.updatedAt,
      };
    }
  }
  return null;
}

/**
 * Removes ONLY manual overrides for a customer cluster (never removes auto-captured blobs).
 */
function clearManualAvatar(dir, rawKeys, { expandCrm = true } = {}) {
  if (!dir) return { cleared: 0 };
  const vDir = vaultDirOf(dir);
  if (!fs.existsSync(vDir)) return { cleared: 0 };
  let keys = normalizeKeyList(rawKeys);
  if (expandCrm && keys.length) keys = expandKeysFromCrmDb(dir, keys);
  let cleared = 0;
  for (const { kind, value } of keys) {
    const ptr = readPointer(vDir, kind, value);
    if (ptr?.source === 'manual') {
      try {
        fs.unlinkSync(pointerFile(vDir, kind, value));
        cleared += 1;
      } catch {}
    }
  }
  return { cleared };
}

/**
 * One-time / idempotent archival sweep: indexes existing per-site OpenWA `.bin` avatars
 * from `<dir>/wa-media-<site>` into `<dir>/crm-avatars/` without overwriting any manual avatar.
 */
function archiveExistingSiteAvatars(dir) {
  const stats = { sitesScanned: 0, candidatesChecked: 0, archivedFiles: 0, keysWritten: 0 };
  if (!dir || !fs.existsSync(dir)) return stats;
  const openwaKey = (account, chat) => crypto.createHash('sha256').update(`avatar\n${account}\n${chat}`).digest('hex');

  const entries = fs.readdirSync(dir);
  const mediaDirs = entries.filter((name) => name.startsWith('wa-media-') && fs.statSync(path.join(dir, name)).isDirectory());

  // Collect global known chats & phone links from crm.db to ensure every cached avatar gets matched
  const globalChats = new Set();
  const chatPhoneMap = new Map();
  const crmPath = path.join(dir, 'crm.db');
  if (fs.existsSync(crmPath)) {
    let cdb = null;
    try {
      cdb = new DatabaseSync(crmPath, { open: true, readOnly: true });
      for (const r of cdb.prepare(`SELECT wa_chat_id FROM crm_wa_touchpoints WHERE wa_chat_id IS NOT NULL AND wa_chat_id != ''`).all()) {
        const ch = normChat(r.wa_chat_id);
        if (ch) globalChats.add(ch);
      }
      for (const r of cdb.prepare(`SELECT kind, normalized_value FROM crm_customer_identities WHERE kind IN ('wa_lid', 'phone')`).all()) {
        if (r.kind === 'wa_lid') {
          const ch = normChat(r.normalized_value);
          if (ch) globalChats.add(ch);
        } else if (r.kind === 'phone') {
          const d = normDigits(r.normalized_value);
          if (d) globalChats.add(`${d}@c.us`);
        }
      }
    } catch {} finally { try { cdb?.close?.(); } catch {} }
  }

  for (const mName of mediaDirs) {
    const siteId = mName.slice('wa-media-'.length);
    const mediaDir = path.join(dir, mName);
    stats.sitesScanned += 1;

    const accounts = new Set();
    const chats = new Set(globalChats);

    const waDbPath = path.join(dir, `wa-${siteId}.db`);
    if (fs.existsSync(waDbPath)) {
      let wdb = null;
      try {
        wdb = new DatabaseSync(waDbPath, { open: true, readOnly: true });
        for (const r of wdb.prepare(`SELECT id FROM account`).all()) if (r?.id) accounts.add(r.id);
        for (const r of wdb.prepare(`SELECT DISTINCT account, chat FROM chat`).all()) {
          if (r?.account) accounts.add(r.account);
          const ch = normChat(r?.chat);
          if (ch) chats.add(ch);
        }
      } catch {} finally { try { wdb?.close?.(); } catch {} }
    }

    const siteDbPath = path.join(dir, `site-${siteId}.db`);
    if (fs.existsSync(siteDbPath)) {
      let sdb = null;
      try {
        sdb = new DatabaseSync(siteDbPath, { open: true, readOnly: true });
        for (const row of sdb.prepare(`SELECT key, json FROM doc WHERE key = 'customers' OR key LIKE 'customers/%'`).all()) {
          try {
            const parsed = JSON.parse(row.json);
            const list = Array.isArray(parsed) ? parsed : [parsed];
            for (const c of list) {
              if (!c || typeof c !== 'object') continue;
              if (c.account) accounts.add(c.account);
              const ch = normChat(c.waChat);
              const d = normDigits(c.phone);
              if (ch) {
                chats.add(ch);
                if (d && !chatPhoneMap.has(ch)) chatPhoneMap.set(ch, d);
              }
              if (d) chats.add(`${d}@c.us`);
            }
          } catch {}
        }
        const accRow = sdb.prepare(`SELECT json FROM doc WHERE key = 'accounts'`).get();
        if (accRow?.json) {
          try {
            for (const a of JSON.parse(accRow.json) || []) if (a?.id) accounts.add(a.id);
          } catch {}
        }
      } catch {} finally { try { sdb?.close?.(); } catch {} }
    }

    for (const acc of accounts) {
      for (const ch of chats) {
        stats.candidatesChecked += 1;
        const binPath = path.join(mediaDir, openwaKey(acc, ch) + '.bin');
        if (!fs.existsSync(binPath)) continue;
        try {
          const bytes = fs.readFileSync(binPath);
          if (!detectImageMime(bytes)) continue;
          const res = saveAvatar(dir, { chat: ch, phone: chatPhoneMap.get(ch) || '' }, { bytes, source: 'archive', expandCrm: true });
          if (res) {
            stats.archivedFiles += 1;
            stats.keysWritten += res.keysWritten;
          }
        } catch {}
      }
    }
  }
  return stats;
}

function readAvatarBlobBySha(dir, sha) {
  if (!dir) return null;
  const vDir = vaultDirOf(dir);
  if (!fs.existsSync(vDir)) return null;
  return readBlob(vDir, String(sha || '').trim().toLowerCase());
}

module.exports = {
  MAX_AVATAR_BYTES,
  detectImageMime,
  normalizeKeyList,
  saveAvatar,
  lookupAvatar,
  readAvatarBlobBySha,
  clearManualAvatar,
  archiveExistingSiteAvatars,
};
