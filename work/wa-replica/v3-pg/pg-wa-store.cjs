'use strict';

/**
 * WA-SCRM Wave M4A: PostgreSQL 16 Live OpenWA Store (`pg-wa-store.cjs`).
 *
 * Drop-in async replacement for SQLite `wa-<site>.db` (`openStore` in openwa-link.cjs).
 * Persists all 7 WA sub-site tables directly into PostgreSQL 16 under Kernel FORCE RLS:
 *   - v3_wa_accounts
 *   - v3_wa_chats
 *   - v3_wa_events (monotonic per-workspace seq protected by pg_advisory_xact_lock)
 *   - v3_wa_seen_messages
 *   - v3_wa_sent
 *   - v3_wa_stickers
 *   - v3_wa_outbox
 *
 * Also exposes cross-site read helpers for `site-api.cjs` (supervisor overview / slot counts)
 * and `health-audit.cjs` so ALL 6 sub-sites run 100% stateless with ZERO `wa-*.db` on disk!
 */

const openwaSlots = require('../openwa-slots.cjs');
const { cleanPgText, sanitizeJsonValue } = require('./pg-json.cjs');

const normSlot = s => openwaSlots.normalizeSlot(s) || openwaSlots.PRIMARY_SLOT;

function mapAccountRow(r) {
  if (!r) return undefined;
  return {
    id: r.account_id,
    session: r.session_id,
    hook: r.hook,
    slot: normSlot(r.slot),
  };
}

function mapChatRow(r) {
  if (!r) return undefined;
  return {
    stamp: Number(r.stamp || 0),
    imported: r.imported ? 1 : 0,
    pinned: r.pinned === null || r.pinned === undefined ? null : (r.pinned ? 1 : 0),
    deep_synced: Number(r.deep_synced || 0),
    archived: r.archived === null || r.archived === undefined ? null : (r.archived ? 1 : 0),
    muted: r.muted === null || r.muted === undefined ? null : (r.muted ? 1 : 0),
    unread: r.unread === null || r.unread === undefined ? null : Number(r.unread),
  };
}

function mapEventRow(r) {
  return {
    seq: Number(r.seq),
    account: r.account_id,
    name: r.name,
    at: r.at instanceof Date ? r.at.toISOString() : String(r.at || ''),
    body: typeof r.body_json === 'string' ? r.body_json : JSON.stringify(r.body_json ?? {}),
  };
}

function mapStickerRow(r) {
  if (!r) return undefined;
  return {
    id: r.id,
    sha: r.sha,
    mime: r.mime,
    size: Number(r.size || 0),
    source_wa: r.source_wa || '',
    created_at: Number(r.created_at || 0),
    used_at: Number(r.used_at || 0),
  };
}

function mapOutboxRow(r) {
  if (!r) return undefined;
  return {
    id: r.id,
    account: r.account_id,
    chat: r.chat_id,
    customer_id: r.customer_id || '',
    text: r.text || '',
    request_id: r.request_id,
    quoted_message_id: r.quoted_message_id || '',
    mentions_json: typeof r.mentions_json === 'string' ? r.mentions_json : JSON.stringify(Array.isArray(r.mentions_json) ? r.mentions_json : []),
    status: r.status || 'queued',
    attempts: Number(r.attempts || 0),
    last_error: r.last_error || '',
    message_id: r.message_id || '',
    created_by: r.created_by || '',
    created_at: Number(r.created_at || 0),
    updated_at: Number(r.updated_at || 0),
    sent_at: Number(r.sent_at || 0),
  };
}

function safeJsonParam(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch { obj = {}; }
  }
  if (obj === undefined || obj === null) obj = {};
  return JSON.stringify(sanitizeJsonValue(obj));
}

function createPgWaStore({
  siteId,
  pgBridge,
  now = () => Date.now(),
  eventsKept = 100000,
  deepSyncVersion = 2,
}) {
  if (!pgBridge?.pools) throw new Error('pg-wa-store requires an initialized pgBridge with pools');
  const pools = pgBridge.pools;
  const slug = String(siteId || '').trim().toLowerCase();
  const stamp = () => new Date(now()).toISOString();

  let cachedWsUid = '';
  async function wsUid() {
    if (cachedWsUid) return cachedWsUid;
    await pgBridge.ensureReady();
    // Resolve or auto-register workspace UID for this sub-site
    const found = await pgBridge.resolveWorkspace(slug, { autoCreate: true });
    if (!found?.uid) throw new Error(`pg-wa-store workspace not found for site=${slug}`);
    cachedWsUid = found.uid;
    return cachedWsUid;
  }

  // Execute inside a fail-closed RLS-scoped `scrm_app` transaction locked strictly to this sub-site's workspace_uid!
  async function withWsTx(fn) {
    const uid = await wsUid();
    return pools.withTenantTx(
      { role: 'agent', username: slug, allowedWorkspaces: [uid] },
      client => fn(client, uid)
    );
  }

  return {
    isPgLive: true,

    async accounts() {
      return withWsTx(async (c, uid) => {
        const res = await c.query(
          `SELECT account_id, session_id, hook, slot FROM v3_wa_accounts WHERE workspace_uid = $1 ORDER BY created_at ASC, account_id ASC`,
          [uid]
        );
        return res.rows.map(mapAccountRow);
      });
    },

    async account(id) {
      return withWsTx(async (c, uid) => {
        const res = await c.query(
          `SELECT account_id, session_id, hook, slot FROM v3_wa_accounts WHERE workspace_uid = $1 AND account_id = $2`,
          [uid, String(id || '')]
        );
        return mapAccountRow(res.rows[0]);
      });
    },

    async accountsInSlot(slot) {
      const s = normSlot(slot);
      return withWsTx(async (c, uid) => {
        const res = await c.query(
          `SELECT account_id, session_id, hook, slot FROM v3_wa_accounts WHERE workspace_uid = $1 AND COALESCE(NULLIF(slot, ''), '1') = $2 ORDER BY created_at ASC, account_id ASC`,
          [uid, s]
        );
        return res.rows.map(mapAccountRow);
      });
    },

    async accountOfSession(session, slot = null) {
      return withWsTx(async (c, uid) => {
        const res = slot
          ? await c.query(
              `SELECT account_id, session_id, hook, slot FROM v3_wa_accounts WHERE workspace_uid = $1 AND session_id = $2 AND COALESCE(NULLIF(slot, ''), '1') = $3`,
              [uid, String(session || ''), normSlot(slot)]
            )
          : await c.query(
              `SELECT account_id, session_id, hook, slot FROM v3_wa_accounts WHERE workspace_uid = $1 AND session_id = $2`,
              [uid, String(session || '')]
            );
        return mapAccountRow(res.rows[0]);
      });
    },

    async addAccount(id, session, hook, slot = openwaSlots.PRIMARY_SLOT) {
      const s = normSlot(slot);
      return withWsTx(async (c, uid) => {
        await c.query(
          `INSERT INTO v3_wa_accounts (workspace_uid, account_id, session_id, hook, slot, created_at)
           VALUES ($1, $2, $3, $4, $5, $6::timestamptz)
           ON CONFLICT (workspace_uid, account_id) DO UPDATE SET
             session_id = EXCLUDED.session_id,
             hook = EXCLUDED.hook,
             slot = EXCLUDED.slot,
             created_at = EXCLUDED.created_at`,
          [uid, cleanPgText(id), cleanPgText(session), cleanPgText(hook), s, stamp()]
        );
      });
    },

    async updateAccountSlot(id, session, hook, slot) {
      const s = normSlot(slot);
      return withWsTx(async (c, uid) => {
        await c.query(
          `UPDATE v3_wa_accounts SET session_id = $3, hook = $4, slot = $5, created_at = $6::timestamptz
           WHERE workspace_uid = $1 AND account_id = $2`,
          [uid, cleanPgText(id), cleanPgText(session), cleanPgText(hook), s, stamp()]
        );
      });
    },

    async removeAccount(id) {
      const acc = cleanPgText(id);
      return withWsTx(async (c, uid) => {
        await c.query(`DELETE FROM v3_wa_accounts WHERE workspace_uid = $1 AND account_id = $2`, [uid, acc]);
        await c.query(`DELETE FROM v3_wa_chats WHERE workspace_uid = $1 AND account_id = $2`, [uid, acc]);
        await c.query(`DELETE FROM v3_wa_seen_messages WHERE workspace_uid = $1 AND account_id = $2`, [uid, acc]);
      });
    },

    async markMessage(account, id) {
      return withWsTx(async (c, uid) => {
        await c.query(
          `INSERT INTO v3_wa_seen_messages (workspace_uid, account_id, msg_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
          [uid, cleanPgText(account), cleanPgText(id)]
        );
      });
    },

    async hasMessage(account, id) {
      return withWsTx(async (c, uid) => {
        const res = await c.query(
          `SELECT 1 FROM v3_wa_seen_messages WHERE workspace_uid = $1 AND account_id = $2 AND msg_id = $3`,
          [uid, cleanPgText(account), cleanPgText(id)]
        );
        return res.rows.length > 0;
      });
    },

    async chat(account, chat) {
      return withWsTx(async (c, uid) => {
        const res = await c.query(
          `SELECT stamp, imported, pinned, deep_synced, archived, muted, unread FROM v3_wa_chats
           WHERE workspace_uid = $1 AND account_id = $2 AND chat_id = $3`,
          [uid, cleanPgText(account), cleanPgText(chat)]
        );
        return mapChatRow(res.rows[0]);
      });
    },

    async keepChat(account, chat, stampVal, imported, pinned = null, archived = null, muted = null, unread = null) {
      return withWsTx(async (c, uid) => {
        await c.query(
          `INSERT INTO v3_wa_chats (workspace_uid, account_id, chat_id, stamp, imported, pinned, archived, muted, unread)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (workspace_uid, account_id, chat_id) DO UPDATE SET
             stamp = GREATEST(v3_wa_chats.stamp, EXCLUDED.stamp),
             imported = (v3_wa_chats.imported OR EXCLUDED.imported),
             pinned = COALESCE(EXCLUDED.pinned, v3_wa_chats.pinned),
             archived = COALESCE(EXCLUDED.archived, v3_wa_chats.archived),
             muted = COALESCE(EXCLUDED.muted, v3_wa_chats.muted),
             unread = COALESCE(EXCLUDED.unread, v3_wa_chats.unread)`,
          [
            uid,
            cleanPgText(account),
            cleanPgText(chat),
            Math.max(0, Math.trunc(Number(stampVal) || 0)),
            Boolean(imported),
            pinned === null || pinned === undefined ? null : Boolean(pinned),
            archived === null || archived === undefined ? null : Boolean(archived),
            muted === null || muted === undefined ? null : Boolean(muted),
            unread === null || unread === undefined ? null : Math.max(0, Math.trunc(Number(unread) || 0)),
          ]
        );
      });
    },

    async pendingDeepChats(account) {
      return withWsTx(async (c, uid) => {
        const res = await c.query(
          `SELECT chat_id FROM v3_wa_chats WHERE workspace_uid = $1 AND account_id = $2 AND imported = TRUE AND deep_synced < $3 ORDER BY stamp DESC`,
          [uid, cleanPgText(account), deepSyncVersion]
        );
        return res.rows.map(r => r.chat_id);
      });
    },

    async markChatDeepSynced(account, chat) {
      return withWsTx(async (c, uid) => {
        await c.query(
          `UPDATE v3_wa_chats SET deep_synced = $4 WHERE workspace_uid = $1 AND account_id = $2 AND chat_id = $3`,
          [uid, cleanPgText(account), cleanPgText(chat), deepSyncVersion]
        );
      });
    },

    async setChatPinned(account, chat, pinned) {
      return withWsTx(async (c, uid) => {
        await c.query(
          `UPDATE v3_wa_chats SET pinned = $4 WHERE workspace_uid = $1 AND account_id = $2 AND chat_id = $3`,
          [uid, cleanPgText(account), cleanPgText(chat), Boolean(pinned)]
        );
      });
    },

    async setChatArchived(account, chat, archived) {
      return withWsTx(async (c, uid) => {
        await c.query(
          `UPDATE v3_wa_chats SET archived = $4 WHERE workspace_uid = $1 AND account_id = $2 AND chat_id = $3`,
          [uid, cleanPgText(account), cleanPgText(chat), Boolean(archived)]
        );
      });
    },

    async setChatMuted(account, chat, muted) {
      return withWsTx(async (c, uid) => {
        await c.query(
          `UPDATE v3_wa_chats SET muted = $4 WHERE workspace_uid = $1 AND account_id = $2 AND chat_id = $3`,
          [uid, cleanPgText(account), cleanPgText(chat), Boolean(muted)]
        );
      });
    },

    async setChatUnread(account, chat, unread) {
      return withWsTx(async (c, uid) => {
        await c.query(
          `INSERT INTO v3_wa_chats (workspace_uid, account_id, chat_id, stamp, imported, unread)
           VALUES ($1, $2, $3, 0, TRUE, $4)
           ON CONFLICT (workspace_uid, account_id, chat_id) DO UPDATE SET unread = EXCLUDED.unread`,
          [uid, cleanPgText(account), cleanPgText(chat), Math.max(0, Math.trunc(Number(unread) || 0))]
        );
      });
    },

    async deleteChatRow(account, chat) {
      return withWsTx(async (c, uid) => {
        await c.query(
          `DELETE FROM v3_wa_chats WHERE workspace_uid = $1 AND account_id = $2 AND chat_id = $3`,
          [uid, cleanPgText(account), cleanPgText(chat)]
        );
      });
    },

    async pinnedChats(account) {
      return withWsTx(async (c, uid) => {
        const res = await c.query(
          `SELECT chat_id FROM v3_wa_chats WHERE workspace_uid = $1 AND account_id = $2 AND pinned = TRUE`,
          [uid, cleanPgText(account)]
        );
        return res.rows.map(r => r.chat_id);
      });
    },

    async archivedChats(account) {
      return withWsTx(async (c, uid) => {
        const res = await c.query(
          `SELECT chat_id FROM v3_wa_chats WHERE workspace_uid = $1 AND account_id = $2 AND archived = TRUE`,
          [uid, cleanPgText(account)]
        );
        return res.rows.map(r => r.chat_id);
      });
    },

    async mutedChats(account) {
      return withWsTx(async (c, uid) => {
        const res = await c.query(
          `SELECT chat_id FROM v3_wa_chats WHERE workspace_uid = $1 AND account_id = $2 AND muted = TRUE`,
          [uid, cleanPgText(account)]
        );
        return res.rows.map(r => r.chat_id);
      });
    },

    async unreadChats(account) {
      return withWsTx(async (c, uid) => {
        const res = await c.query(
          `SELECT chat_id, unread FROM v3_wa_chats WHERE workspace_uid = $1 AND account_id = $2 AND unread > 0`,
          [uid, cleanPgText(account)]
        );
        const out = {};
        for (const r of res.rows) out[r.chat_id] = Number(r.unread);
        return out;
      });
    },

    async reconcileAccountPins(account, pinnedIds) {
      const acc = cleanPgText(account);
      const ids = Array.isArray(pinnedIds) ? pinnedIds.map(cleanPgText) : [];
      return withWsTx(async (c, uid) => {
        await c.query(
          `UPDATE v3_wa_chats SET pinned = FALSE WHERE workspace_uid = $1 AND account_id = $2 AND pinned = TRUE AND NOT (chat_id = ANY($3::text[]))`,
          [uid, acc, ids]
        );
        if (ids.length) {
          await c.query(
            `UPDATE v3_wa_chats SET pinned = TRUE WHERE workspace_uid = $1 AND account_id = $2 AND chat_id = ANY($3::text[])`,
            [uid, acc, ids]
          );
        }
      });
    },

    async reconcileAccountStates(account, { pinnedIds = [], archivedIds = [], mutedIds = [], unreadMap = {} } = {}) {
      const acc = cleanPgText(account);
      return withWsTx(async (c, uid) => {
        const syncBool = async (col, rawIds) => {
          const ids = Array.isArray(rawIds) ? rawIds.map(cleanPgText) : [];
          await c.query(
            `UPDATE v3_wa_chats SET ${col} = FALSE WHERE workspace_uid = $1 AND account_id = $2 AND ${col} = TRUE AND NOT (chat_id = ANY($3::text[]))`,
            [uid, acc, ids]
          );
          if (ids.length) {
            await c.query(
              `UPDATE v3_wa_chats SET ${col} = TRUE WHERE workspace_uid = $1 AND account_id = $2 AND chat_id = ANY($3::text[])`,
              [uid, acc, ids]
            );
          }
        };
        await syncBool('pinned', pinnedIds);
        await syncBool('archived', archivedIds);
        await syncBool('muted', mutedIds);
        const unreadKeys = Object.keys(unreadMap || {}).map(cleanPgText);
        await c.query(
          `UPDATE v3_wa_chats SET unread = 0 WHERE workspace_uid = $1 AND account_id = $2 AND unread > 0 AND NOT (chat_id = ANY($3::text[]))`,
          [uid, acc, unreadKeys]
        );
        for (const [id, cnt] of Object.entries(unreadMap || {})) {
          await c.query(
            `UPDATE v3_wa_chats SET unread = $4 WHERE workspace_uid = $1 AND account_id = $2 AND chat_id = $3`,
            [uid, acc, cleanPgText(id), Math.max(0, Math.trunc(Number(cnt) || 0))]
          );
        }
      });
    },

    async addEvent({ key, account, name, at, body }) {
      const cleanKey = cleanPgText(key);
      const cleanAcc = cleanPgText(account);
      const cleanName = cleanPgText(name);
      const ts = Number.isNaN(Date.parse(at)) ? stamp() : new Date(at).toISOString();
      const bodyStr = safeJsonParam(body);
      return withWsTx(async (c, uid) => {
        await c.query(`SELECT pg_advisory_xact_lock(hashtext('wa_event_seq:' || $1))`, [uid]);
        const dup = await c.query(
          `SELECT 1 FROM v3_wa_events WHERE workspace_uid = $1 AND event_key = $2`,
          [uid, cleanKey]
        );
        if (dup.rows.length > 0) return false;
        const maxRow = await c.query(
          `SELECT COALESCE(MAX(seq), 0)::bigint AS m FROM v3_wa_events WHERE workspace_uid = $1`,
          [uid]
        );
        const nextSeq = Number(maxRow.rows[0]?.m || 0) + 1;
        await c.query(
          `INSERT INTO v3_wa_events (workspace_uid, seq, event_key, account_id, name, at, body_json)
           VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::jsonb)`,
          [uid, nextSeq, cleanKey, cleanAcc, cleanName, ts, bodyStr]
        );
        if (nextSeq % 1000 === 0 && nextSeq > eventsKept) {
          await c.query(
            `DELETE FROM v3_wa_events WHERE workspace_uid = $1 AND seq <= $2`,
            [uid, nextSeq - eventsKept]
          );
        }
        return true;
      });
    },

    async eventsAfter(seq, limit) {
      return withWsTx(async (c, uid) => {
        const res = await c.query(
          `SELECT seq, account_id, name, at, body_json FROM v3_wa_events
           WHERE workspace_uid = $1 AND seq > $2 ORDER BY seq ASC LIMIT $3`,
          [uid, Number(seq) || 0, Math.max(1, Number(limit) || 200)]
        );
        return res.rows.map(mapEventRow);
      });
    },

    async receiptsBefore(seq, ids) {
      if (!Array.isArray(ids) || !ids.length) return [];
      const cleanIds = ids.map(cleanPgText).filter(Boolean);
      if (!cleanIds.length) return [];
      return withWsTx(async (c, uid) => {
        const res = await c.query(
          `SELECT seq, account_id,
                  COALESCE(body_json->>'messageId', body_json->>'id') AS msg_id,
                  body_json->>'status' AS status
           FROM v3_wa_events
           WHERE workspace_uid = $1
             AND name = 'message.ack'
             AND seq < $2
             AND COALESCE(body_json->>'messageId', body_json->>'id') = ANY($3::text[])`,
          [uid, Number(seq) || 0, cleanIds]
        );
        return res.rows.map(r => ({
          seq: Number(r.seq),
          account: r.account_id,
          id: r.msg_id,
          status: r.status,
        }));
      });
    },

    async lastEvent() {
      return withWsTx(async (c, uid) => {
        const res = await c.query(
          `SELECT COALESCE(MAX(seq), 0)::bigint AS seq FROM v3_wa_events WHERE workspace_uid = $1`,
          [uid]
        );
        return Number(res.rows[0]?.seq || 0);
      });
    },

    async request(id) {
      return withWsTx(async (c, uid) => {
        const res = await c.query(
          `SELECT request_id, digest, outcome_json FROM v3_wa_sent WHERE workspace_uid = $1 AND request_id = $2`,
          [uid, cleanPgText(id)]
        );
        const r = res.rows[0];
        if (!r) return undefined;
        return {
          request: r.request_id,
          digest: r.digest,
          outcome: r.outcome_json === null || r.outcome_json === undefined ? null : JSON.stringify(r.outcome_json),
        };
      });
    },

    async addRequest(id, digest) {
      return withWsTx(async (c, uid) => {
        await c.query(
          `INSERT INTO v3_wa_sent (workspace_uid, request_id, digest, outcome_json, at)
           VALUES ($1, $2, $3, NULL, $4::timestamptz)
           ON CONFLICT (workspace_uid, request_id) DO NOTHING`,
          [uid, cleanPgText(id), cleanPgText(digest), stamp()]
        );
      });
    },

    async finishRequest(id, outcome) {
      return withWsTx(async (c, uid) => {
        await c.query(
          `UPDATE v3_wa_sent SET outcome_json = $3::jsonb WHERE workspace_uid = $1 AND request_id = $2`,
          [uid, cleanPgText(id), safeJsonParam(outcome)]
        );
      });
    },

    async stickers() {
      return withWsTx(async (c, uid) => {
        const res = await c.query(
          `SELECT id, sha, mime, size, source_wa, created_at, used_at FROM v3_wa_stickers
           WHERE workspace_uid = $1 ORDER BY GREATEST(created_at, used_at) DESC, created_at DESC`,
          [uid]
        );
        return res.rows.map(mapStickerRow);
      });
    },

    async sticker(id) {
      return withWsTx(async (c, uid) => {
        const res = await c.query(
          `SELECT id, sha, mime, size, source_wa, created_at, used_at FROM v3_wa_stickers WHERE workspace_uid = $1 AND id = $2`,
          [uid, cleanPgText(id)]
        );
        return mapStickerRow(res.rows[0]);
      });
    },

    async stickerBySha(sha) {
      return withWsTx(async (c, uid) => {
        const res = await c.query(
          `SELECT id, sha, mime, size, source_wa, created_at, used_at FROM v3_wa_stickers WHERE workspace_uid = $1 AND sha = $2 LIMIT 1`,
          [uid, cleanPgText(sha)]
        );
        return mapStickerRow(res.rows[0]);
      });
    },

    async stickerCount() {
      return withWsTx(async (c, uid) => {
        const res = await c.query(
          `SELECT COUNT(*)::int AS c FROM v3_wa_stickers WHERE workspace_uid = $1`,
          [uid]
        );
        return Number(res.rows[0]?.c || 0);
      });
    },

    async addSticker({ id, sha, mime, size, sourceWa, createdAt }) {
      return withWsTx(async (c, uid) => {
        await c.query(
          `INSERT INTO v3_wa_stickers (workspace_uid, id, sha, mime, size, source_wa, created_at, used_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 0)`,
          [uid, cleanPgText(id), cleanPgText(sha), cleanPgText(mime), Number(size) || 0, cleanPgText(sourceWa || ''), Number(createdAt) || now()]
        );
      });
    },

    async setStickerSourceWa(id, sourceWa) {
      return withWsTx(async (c, uid) => {
        await c.query(
          `UPDATE v3_wa_stickers SET source_wa = $3 WHERE workspace_uid = $1 AND id = $2 AND source_wa = ''`,
          [uid, cleanPgText(id), cleanPgText(sourceWa || '')]
        );
      });
    },

    async touchSticker(id, usedAt) {
      return withWsTx(async (c, uid) => {
        await c.query(
          `UPDATE v3_wa_stickers SET used_at = $3 WHERE workspace_uid = $1 AND id = $2`,
          [uid, cleanPgText(id), Number(usedAt) || now()]
        );
      });
    },

    async deleteSticker(id) {
      return withWsTx(async (c, uid) => {
        const res = await c.query(
          `DELETE FROM v3_wa_stickers WHERE workspace_uid = $1 AND id = $2`,
          [uid, cleanPgText(id)]
        );
        return Number(res.rowCount || 0) > 0;
      });
    },

    async outboxList({ limit = 100 } = {}) {
      const cutoff = now() - 24 * 60 * 60 * 1000;
      const lim = Math.max(1, Math.min(200, Number(limit) || 100));
      return withWsTx(async (c, uid) => {
        const res = await c.query(
          `SELECT * FROM v3_wa_outbox
           WHERE workspace_uid = $1
             AND (status IN ('queued', 'sending', 'failed') OR (status = 'sent' AND sent_at >= $2))
           ORDER BY CASE status WHEN 'failed' THEN 0 WHEN 'queued' THEN 1 WHEN 'sending' THEN 2 ELSE 3 END, created_at DESC
           LIMIT $3`,
          [uid, cutoff, lim]
        );
        return res.rows.map(mapOutboxRow);
      });
    },

    async outboxGet(id) {
      return withWsTx(async (c, uid) => {
        const res = await c.query(
          `SELECT * FROM v3_wa_outbox WHERE workspace_uid = $1 AND id = $2`,
          [uid, cleanPgText(id)]
        );
        return mapOutboxRow(res.rows[0]);
      });
    },

    async outboxByRequest(reqId) {
      return withWsTx(async (c, uid) => {
        const res = await c.query(
          `SELECT * FROM v3_wa_outbox WHERE workspace_uid = $1 AND request_id = $2`,
          [uid, cleanPgText(reqId)]
        );
        return mapOutboxRow(res.rows[0]);
      });
    },

    async outboxDueForAccount(account) {
      return withWsTx(async (c, uid) => {
        const res = await c.query(
          `SELECT * FROM v3_wa_outbox WHERE workspace_uid = $1 AND account_id = $2 AND status = 'queued' ORDER BY created_at ASC LIMIT 50`,
          [uid, cleanPgText(account)]
        );
        return res.rows.map(mapOutboxRow);
      });
    },

    async outboxCounts() {
      return withWsTx(async (c, uid) => {
        const res = await c.query(
          `SELECT
             COUNT(*) FILTER (WHERE status = 'queued')::int AS queued,
             COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
             COUNT(*) FILTER (WHERE status = 'sent')::int AS sent
           FROM v3_wa_outbox WHERE workspace_uid = $1`,
          [uid]
        );
        const r = res.rows[0] || {};
        return { queued: Number(r.queued || 0), failed: Number(r.failed || 0), sent: Number(r.sent || 0) };
      });
    },

    async outboxEnqueue({ id, account, chat, customerId = '', text, requestId, quotedMessageId = '', mentions = [], createdBy = '' }) {
      const t = now();
      return withWsTx(async (c, uid) => {
        const res = await c.query(
          `INSERT INTO v3_wa_outbox
            (workspace_uid, id, account_id, chat_id, customer_id, text, request_id, quoted_message_id, mentions_json, status, attempts, last_error, message_id, created_by, created_at, updated_at, sent_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, 'queued', 0, '', '', $10, $11, $11, 0)
           RETURNING *`,
          [
            uid,
            cleanPgText(id),
            cleanPgText(account),
            cleanPgText(chat),
            cleanPgText(customerId),
            cleanPgText(text),
            cleanPgText(requestId),
            cleanPgText(quotedMessageId),
            JSON.stringify(Array.isArray(mentions) ? mentions : []),
            cleanPgText(createdBy),
            t,
          ]
        );
        return mapOutboxRow(res.rows[0]);
      });
    },

    async outboxUpdate(id, patch = {}) {
      return withWsTx(async (c, uid) => {
        const sets = ['updated_at = $3'];
        const vals = [uid, cleanPgText(id), now()];
        const map = [
          ['account', 'account_id'],
          ['status', 'status'],
          ['attempts', 'attempts'],
          ['lastError', 'last_error'],
          ['messageId', 'message_id'],
          ['sentAt', 'sent_at'],
        ];
        for (const [k, col] of map) {
          if (patch[k] !== undefined) {
            vals.push(typeof patch[k] === 'string' ? cleanPgText(patch[k]) : patch[k]);
            sets.push(`${col} = $${vals.length}`);
          }
        }
        const res = await c.query(
          `UPDATE v3_wa_outbox SET ${sets.join(', ')} WHERE workspace_uid = $1 AND id = $2 RETURNING *`,
          vals
        );
        return mapOutboxRow(res.rows[0]);
      });
    },

    close() {
      // Pool lifecycle is owned by pgBridge.close()
    },
  };
}

// ---- Cross-Site Admin/Supervisor Read Helpers (for site-api.cjs & health-audit.cjs) ----

async function readSiteWaOverviewFromPg(pools, slug, dayStartMs) {
  const cleanSlug = String(slug || '').trim().toLowerCase();
  const wsRes = await pools.adminPool.query(`SELECT workspace_uid FROM v3_workspaces WHERE slug = $1`, [cleanSlug]);
  const wsUid = wsRes.rows[0]?.workspace_uid;
  if (!wsUid) return null;

  const accRows = (await pools.adminPool.query(
    `SELECT account_id, session_id, slot FROM v3_wa_accounts WHERE workspace_uid = $1 ORDER BY created_at ASC`,
    [wsUid]
  )).rows;
  const activeIds = accRows.map(r => r.account_id);
  let waStatus = 'unlinked';
  if (activeIds.length > 0) {
    const states = [];
    for (const accId of activeIds) {
      const ev = (await pools.adminPool.query(
        `SELECT name, body_json FROM v3_wa_events
         WHERE workspace_uid = $1 AND account_id = $2
           AND name IN ('session.status', 'session.authenticated', 'session.disconnected')
         ORDER BY seq DESC LIMIT 1`,
        [wsUid, accId]
      )).rows[0];
      if (!ev) { states.push('scan'); continue; }
      if (ev.name === 'session.authenticated') states.push('online');
      else if (ev.name === 'session.disconnected') states.push('reconnect');
      else {
        const st = String(ev.body_json?.status || '').toLowerCase();
        if (st === 'working' || st === 'authenticated' || st === 'ready') states.push('online');
        else if (['qr_ready', 'scan_qr_code', 'starting', 'initializing', 'created', 'authenticating'].includes(st)) states.push('scan');
        else states.push('reconnect');
      }
    }
    if (states.includes('online')) waStatus = 'online';
    else if (states.includes('scan')) waStatus = 'scan';
    else waStatus = 'reconnect';
  }
  const dayIso = new Date(dayStartMs).toISOString();
  const sentRows = (await pools.adminPool.query(
    `SELECT outcome_json FROM v3_wa_sent WHERE workspace_uid = $1 AND at >= $2::timestamptz AND outcome_json IS NOT NULL`,
    [wsUid, dayIso]
  )).rows;
  let todayWebSentCount = 0;
  for (const r of sentRows) {
    const o = r.outcome_json;
    if (o && (o.status === 200 || o.messageId)) todayWebSentCount += 1;
  }
  return {
    activeIds,
    accounts: accRows.map(r => ({ id: r.account_id, session: r.session_id, slot: normSlot(r.slot) })),
    waStatus,
    todayWebSentCount,
  };
}

async function listSiteAccountsFromPg(pools, slug) {
  const cleanSlug = String(slug || '').trim().toLowerCase();
  const res = await pools.adminPool.query(
    `SELECT a.account_id AS id, a.session_id AS session, a.slot
     FROM v3_wa_accounts a
     JOIN v3_workspaces w ON w.workspace_uid = a.workspace_uid
     WHERE w.slug = $1
     ORDER BY a.created_at ASC, a.account_id ASC`,
    [cleanSlug]
  );
  return res.rows.map(r => ({ id: r.id, session: r.session, slot: normSlot(r.slot) }));
}

async function countSiteSlotAccountsFromPg(pools, slug, slot) {
  const cleanSlug = String(slug || '').trim().toLowerCase();
  const s = normSlot(slot);
  const res = await pools.adminPool.query(
    `SELECT COUNT(*)::int AS c
     FROM v3_wa_accounts a
     JOIN v3_workspaces w ON w.workspace_uid = a.workspace_uid
     WHERE w.slug = $1 AND COALESCE(NULLIF(a.slot, ''), '1') = $2`,
    [cleanSlug, s]
  );
  return Number(res.rows[0]?.c || 0);
}

async function readSiteAccountEventStatesFromPg(pools, slug, accountIds) {
  const out = new Map();
  if (!Array.isArray(accountIds) || !accountIds.length) return out;
  const cleanSlug = String(slug || '').trim().toLowerCase();
  const wsRes = await pools.adminPool.query(`SELECT workspace_uid FROM v3_workspaces WHERE slug = $1`, [cleanSlug]);
  const wsUid = wsRes.rows[0]?.workspace_uid;
  if (!wsUid) return out;
  for (const accId of accountIds) {
    const latest = (await pools.adminPool.query(
      `SELECT seq, name, body_json FROM v3_wa_events
       WHERE workspace_uid = $1 AND account_id = $2
         AND name IN ('session.status', 'session.authenticated', 'session.disconnected')
       ORDER BY seq DESC LIMIT 1`,
      [wsUid, accId]
    )).rows[0] || null;
    const msgRow = (await pools.adminPool.query(
      `SELECT COALESCE(MAX(seq), 0)::bigint AS seq FROM v3_wa_events
       WHERE workspace_uid = $1 AND account_id = $2
         AND name IN ('message.received', 'message.sent')`,
      [wsUid, accId]
    )).rows[0];
    out.set(accId, {
      latest: latest ? { seq: Number(latest.seq), name: latest.name, body: latest.body_json || {} } : null,
      lastMsgSeq: Number(msgRow?.seq || 0),
    });
  }
  return out;
}

async function readSiteWaTechTelemetryFromPg(pools, slug) {
  const cleanSlug = String(slug || '').trim().toLowerCase();
  const wsRes = await pools.adminPool.query(`SELECT workspace_uid FROM v3_workspaces WHERE slug = $1`, [cleanSlug]);
  const wsUid = wsRes.rows[0]?.workspace_uid;
  if (!wsUid) return null;
  const accRows = (await pools.adminPool.query(
    `SELECT account_id AS id, session_id AS session, slot FROM v3_wa_accounts WHERE workspace_uid = $1 ORDER BY created_at ASC`,
    [wsUid]
  )).rows;
  const chatStats = (await pools.adminPool.query(
    `SELECT COUNT(*)::int AS total,
            COALESCE(SUM(CASE WHEN imported THEN 1 ELSE 0 END), 0)::int AS imp,
            COALESCE(SUM(CASE WHEN deep_synced >= 3 THEN 1 ELSE 0 END), 0)::int AS deep
     FROM v3_wa_chats WHERE workspace_uid = $1`,
    [wsUid]
  )).rows[0] || {};
  const seenRow = (await pools.adminPool.query(`SELECT COUNT(*)::int AS c FROM v3_wa_seen_messages WHERE workspace_uid = $1`, [wsUid])).rows[0];
  const evRow = (await pools.adminPool.query(`SELECT COUNT(*)::int AS c FROM v3_wa_events WHERE workspace_uid = $1`, [wsUid])).rows[0];
  return {
    activeAccounts: accRows.map(r => ({ id: r.id, session: r.session, slot: normSlot(r.slot) })),
    accountCount: accRows.length,
    totalChats: Number(chatStats.total || 0),
    importedChats: Number(chatStats.imp || 0),
    deepSyncedChats: Number(chatStats.deep || 0),
    seenMessages: Number(seenRow?.c || 0),
    eventCount: Number(evRow?.c || 0),
  };
}

module.exports = {
  createPgWaStore,
  readSiteWaOverviewFromPg,
  listSiteAccountsFromPg,
  countSiteSlotAccountsFromPg,
  readSiteAccountEventStatesFromPg,
  readSiteWaTechTelemetryFromPg,
};
