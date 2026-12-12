'use strict';

/**
 * WA-SCRM Wave M4A: PostgreSQL 16 Live Scripts Library Store (`pg-scripts-store.cjs`).
 *
 * Drop-in async replacement for `/data/scripts.db` (`scripts-store.cjs`).
 * Persists `v3_script_groups` and `v3_scripts` directly in PostgreSQL 16 with atomic
 * ETag version tracking in `v3_sync_state('scripts_version')`.
 */

const crypto = require('node:crypto');
const { userZone, canWriteZone } = require('../materials-store.cjs');
const { cleanShortcut, MAX_BODY, MAX_TITLE, MAX_SUMMARY } = require('../scripts-store.cjs');
const { cleanPgText } = require('./pg-json.cjs');

const MAX_GROUPS = 500;
const MAX_ITEMS = 3000;
const MAX_GROUP_NAME = 30;
const MAX_GROUP_NOTE = 120;
const ZONE_ID = /^(public|[a-z0-9][a-z0-9_-]{0,39})$/;
const GROUP_ID = /^sg_[a-z0-9]{6,32}$/;
const ITEM_ID = /^scr_[a-z0-9]{6,32}$/;
const VERSION_KEY = 'scripts_version';

const problem = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra });
const makeId = prefix => `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
const isoStr = v => (v instanceof Date ? v.toISOString() : String(v || ''));

function rowToGroup(r) {
  return {
    id: r.id,
    zone: r.zone,
    name: r.name,
    note: r.note || '',
    createdBy: r.created_by,
    createdByName: r.created_by_name,
    createdAt: isoStr(r.created_at),
    updatedAt: isoStr(r.updated_at),
  };
}

function rowToItem(r) {
  return {
    id: r.id,
    zone: r.zone,
    groupId: r.group_id || '',
    title: r.title,
    body: r.body,
    cnSummary: r.cn_summary || '',
    shortcut: r.shortcut || '',
    pinned: Boolean(r.pinned),
    useCount: Number(r.use_count) || 0,
    lastUsedAt: r.last_used_at || '',
    createdBy: r.created_by,
    createdByName: r.created_by_name,
    createdAt: isoStr(r.created_at),
    updatedAt: isoStr(r.updated_at),
  };
}

function createPgScriptsStore({ pgBridge, now = () => Date.now() }) {
  if (!pgBridge?.pools) throw new Error('pg-scripts-store requires an initialized pgBridge');
  const pools = pgBridge.pools;
  const stamp = () => new Date(now()).toISOString();

  async function ensure() {
    await pgBridge.ensureReady();
  }

  async function getVersion() {
    await ensure();
    const res = await pools.adminPool.query(`SELECT value FROM v3_sync_state WHERE key = $1`, [VERSION_KEY]);
    const n = Number(res.rows[0]?.value);
    return Number.isFinite(n) && n >= 1 ? n : 1;
  }

  async function bumpVersion(client) {
    const res = await client.query(
      `INSERT INTO v3_sync_state (key, value, updated_at)
       VALUES ($1, '2', NOW())
       ON CONFLICT (key) DO UPDATE SET
         value = ((CASE WHEN v3_sync_state.value ~ '^[0-9]+$' THEN v3_sync_state.value::bigint ELSE 1 END) + 1)::text,
         updated_at = NOW()
       RETURNING value`,
      [VERSION_KEY]
    );
    return Number(res.rows[0]?.value || 2);
  }

  async function list(user, users = []) {
    await ensure();
    const [version, gRes, iRes] = await Promise.all([
      getVersion(),
      pools.adminPool.query(`SELECT * FROM v3_script_groups ORDER BY zone ASC, created_at ASC`),
      pools.adminPool.query(`SELECT * FROM v3_scripts ORDER BY pinned DESC, use_count DESC, updated_at DESC, id DESC`),
    ]);
    const groups = gRes.rows.map(rowToGroup);
    const items = iRes.rows.map(rowToItem);
    const myZone = userZone(user);
    const counts = new Map();
    for (const item of items) counts.set(item.zone, (counts.get(item.zone) || 0) + 1);

    const folderMap = new Map();
    for (const u of users) {
      if (u.disabled) continue;
      if (u.role === 'agent' && u.site && ZONE_ID.test(u.site) && u.site !== 'public') {
        if (!folderMap.has(u.site)) folderMap.set(u.site, { id: u.site, ownerName: u.name || u.username });
      }
    }
    if (myZone !== 'public' && !folderMap.has(myZone)) {
      folderMap.set(myZone, { id: myZone, ownerName: user.name || user.username });
    }
    for (const g of groups) {
      if (g.zone !== 'public' && !folderMap.has(g.zone)) folderMap.set(g.zone, { id: g.zone, ownerName: g.createdByName || g.zone });
    }
    for (const item of items) {
      if (item.zone !== 'public' && !folderMap.has(item.zone)) folderMap.set(item.zone, { id: item.zone, ownerName: item.createdByName || item.zone });
    }

    const otherFolders = [...folderMap.values()]
      .filter(f => f.id !== myZone)
      .sort((a, b) => a.ownerName.localeCompare(b.ownerName, 'zh-CN'));
    const myFolder = myZone !== 'public' && folderMap.has(myZone) ? [folderMap.get(myZone)] : [];

    const zones = [
      { id: 'public', name: '公共话术区', ownerName: '全员共享', kind: 'public', isMine: false, editable: true, itemCount: counts.get('public') || 0 },
      ...[...myFolder, ...otherFolders].map(f => ({
        id: f.id,
        name: f.id === myZone ? `我的话术（${f.ownerName}）` : `${f.ownerName}的话术`,
        ownerName: f.ownerName,
        kind: 'employee',
        isMine: f.id === myZone,
        editable: canWriteZone(user, f.id),
        itemCount: counts.get(f.id) || 0,
      })),
    ];

    return {
      version,
      myZone,
      myZoneName: folderMap.get(myZone)?.ownerName || user.name || user.username,
      canManageAll: user.role === 'supervisor' || user.role === 'admin',
      zones,
      groups,
      items,
    };
  }

  async function createGroup(user, { zone, name, note = '' }) {
    const z = String(zone || '').trim().toLowerCase();
    const n = cleanPgText(String(name || '').trim());
    const nt = cleanPgText(String(note || '').trim().slice(0, MAX_GROUP_NOTE));
    if (!ZONE_ID.test(z) || !n || n.length > MAX_GROUP_NAME) throw problem('invalid-request');
    if (!canWriteZone(user, z)) throw problem('forbidden');
    await ensure();
    return pools.withAdminTx(async c => {
      const total = Number((await c.query(`SELECT COUNT(*)::int AS c FROM v3_script_groups`)).rows[0]?.c || 0);
      if (total >= MAX_GROUPS) throw problem('limit-reached');
      const dup = await c.query(`SELECT 1 FROM v3_script_groups WHERE zone = $1 AND lower(name) = lower($2)`, [z, n]);
      if (dup.rows.length) throw problem('duplicate-name');
      const id = makeId('sg'), at = stamp();
      const ins = await c.query(
        `INSERT INTO v3_script_groups (id, zone, name, note, created_by, created_by_name, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $7::timestamptz) RETURNING *`,
        [id, z, n, nt, cleanPgText(user.username), cleanPgText(user.name || user.username), at]
      );
      const version = await bumpVersion(c);
      return { version, group: rowToGroup(ins.rows[0]) };
    });
  }

  async function updateGroup(user, { id, name, note = '' }) {
    const gid = String(id || '').trim();
    const n = cleanPgText(String(name || '').trim());
    const nt = cleanPgText(String(note || '').trim().slice(0, MAX_GROUP_NOTE));
    if (!GROUP_ID.test(gid) || !n || n.length > MAX_GROUP_NAME) throw problem('invalid-request');
    await ensure();
    return pools.withAdminTx(async c => {
      const existing = (await c.query(`SELECT * FROM v3_script_groups WHERE id = $1`, [gid])).rows[0];
      if (!existing) throw problem('not-found');
      if (!canWriteZone(user, existing.zone)) throw problem('forbidden');
      const dup = await c.query(`SELECT 1 FROM v3_script_groups WHERE zone = $1 AND lower(name) = lower($2) AND id <> $3`, [existing.zone, n, gid]);
      if (dup.rows.length) throw problem('duplicate-name');
      const upd = await c.query(
        `UPDATE v3_script_groups SET name = $2, note = $3, updated_at = $4::timestamptz WHERE id = $1 RETURNING *`,
        [gid, n, nt, stamp()]
      );
      const version = await bumpVersion(c);
      return { version, group: rowToGroup(upd.rows[0]) };
    });
  }

  async function deleteGroup(user, { id }) {
    const gid = String(id || '').trim();
    if (!GROUP_ID.test(gid)) throw problem('invalid-request');
    await ensure();
    return pools.withAdminTx(async c => {
      const existing = (await c.query(`SELECT * FROM v3_script_groups WHERE id = $1`, [gid])).rows[0];
      if (!existing) throw problem('not-found');
      if (!canWriteZone(user, existing.zone)) throw problem('forbidden');
      const used = await c.query(`SELECT 1 FROM v3_scripts WHERE group_id = $1 LIMIT 1`, [gid]);
      if (used.rows.length) throw problem('group-not-empty');
      await c.query(`DELETE FROM v3_script_groups WHERE id = $1`, [gid]);
      const version = await bumpVersion(c);
      return { version, deleted: gid };
    });
  }

  async function saveItem(user, meta = {}) {
    const editId = meta.id ? String(meta.id).trim() : '';
    await ensure();
    return pools.withAdminTx(async c => {
      const existing = editId ? (ITEM_ID.test(editId) ? (await c.query(`SELECT * FROM v3_scripts WHERE id = $1`, [editId])).rows[0] : null) : null;
      if (editId && !existing) throw problem('not-found');
      if (existing && !canWriteZone(user, existing.zone)) throw problem('forbidden');

      const zone = String(meta.zone || existing?.zone || '').trim().toLowerCase();
      if (!ZONE_ID.test(zone)) throw problem('invalid-request');
      if (!canWriteZone(user, zone)) throw problem('forbidden');

      const title = cleanPgText(String(meta.title || '').trim());
      if (!title || title.length > MAX_TITLE) throw problem('invalid-request');

      const body = cleanPgText(String(meta.body ?? '').trim());
      if (!body) throw problem('invalid-request');
      if (body.length > MAX_BODY) throw problem('too-long');

      const cnSummary = cleanPgText(String(meta.cnSummary ?? existing?.cn_summary ?? '').trim().slice(0, MAX_SUMMARY));
      const shortcut = meta.shortcut !== undefined ? cleanShortcut(meta.shortcut) : (existing?.shortcut || '');
      const pinned = meta.pinned !== undefined ? Boolean(meta.pinned) : (existing ? Boolean(existing.pinned) : false);

      const groupId = String(meta.groupId ?? '').trim();
      if (groupId) {
        if (!GROUP_ID.test(groupId)) throw problem('invalid-request');
        const g = (await c.query(`SELECT zone FROM v3_script_groups WHERE id = $1`, [groupId])).rows[0];
        if (!g || g.zone !== zone) throw problem('invalid-request');
      }

      if (!existing) {
        const total = Number((await c.query(`SELECT COUNT(*)::int AS c FROM v3_scripts`)).rows[0]?.c || 0);
        if (total >= MAX_ITEMS) throw problem('limit-reached');
      }

      const id = existing ? existing.id : makeId('scr');
      const at = stamp();
      let row;
      if (existing) {
        row = (await c.query(
          `UPDATE v3_scripts
           SET zone = $2, group_id = $3, title = $4, body = $5, cn_summary = $6, shortcut = $7, pinned = $8, updated_at = $9::timestamptz
           WHERE id = $1 RETURNING *`,
          [id, zone, groupId, title, body, cnSummary, shortcut, pinned, at]
        )).rows[0];
      } else {
        row = (await c.query(
          `INSERT INTO v3_scripts (id, zone, group_id, title, body, cn_summary, shortcut, pinned, use_count, last_used_at, created_by, created_by_name, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, '', $9, $10, $11::timestamptz, $11::timestamptz) RETURNING *`,
          [id, zone, groupId, title, body, cnSummary, shortcut, pinned, cleanPgText(user.username), cleanPgText(user.name || user.username), at]
        )).rows[0];
      }
      const version = await bumpVersion(c);
      return { version, item: rowToItem(row) };
    });
  }

  async function togglePin(user, { id, pinned }) {
    const sid = String(id || '').trim();
    if (!ITEM_ID.test(sid)) throw problem('invalid-request');
    await ensure();
    return pools.withAdminTx(async c => {
      const existing = (await c.query(`SELECT * FROM v3_scripts WHERE id = $1`, [sid])).rows[0];
      if (!existing) throw problem('not-found');
      if (!canWriteZone(user, existing.zone)) throw problem('forbidden');
      const nextPinned = pinned === undefined ? !existing.pinned : Boolean(pinned);
      const upd = (await c.query(
        `UPDATE v3_scripts SET pinned = $2, updated_at = $3::timestamptz WHERE id = $1 RETURNING *`,
        [sid, nextPinned, stamp()]
      )).rows[0];
      const version = await bumpVersion(c);
      return { version, item: rowToItem(upd) };
    });
  }

  async function recordUse(user, { id }) {
    if (!user) throw problem('forbidden');
    const sid = String(id || '').trim();
    if (!ITEM_ID.test(sid)) throw problem('invalid-request');
    await ensure();
    return pools.withAdminTx(async c => {
      const upd = (await c.query(
        `UPDATE v3_scripts SET use_count = use_count + 1, last_used_at = $2 WHERE id = $1 RETURNING *`,
        [sid, stamp()]
      )).rows[0];
      if (!upd) throw problem('not-found');
      const version = await bumpVersion(c);
      return { version, item: rowToItem(upd) };
    });
  }

  async function moveItems(user, { ids, zone, groupId = '' }) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 200) throw problem('invalid-request');
    const cleanIds = [...new Set(ids.map(x => String(x || '').trim()))];
    if (cleanIds.some(id => !ITEM_ID.test(id))) throw problem('invalid-request');
    const targetZone = String(zone || '').trim().toLowerCase();
    if (!ZONE_ID.test(targetZone)) throw problem('invalid-request');
    if (!canWriteZone(user, targetZone)) throw problem('forbidden');
    const gid = String(groupId || '').trim();
    await ensure();
    return pools.withAdminTx(async c => {
      if (gid) {
        if (!GROUP_ID.test(gid)) throw problem('invalid-request');
        const g = (await c.query(`SELECT zone FROM v3_script_groups WHERE id = $1`, [gid])).rows[0];
        if (!g || g.zone !== targetZone) throw problem('invalid-request');
      }
      const rows = (await c.query(`SELECT id, zone FROM v3_scripts WHERE id = ANY($1::text[])`, [cleanIds])).rows;
      if (!rows.length) throw problem('not-found');
      if (rows.some(r => !canWriteZone(user, r.zone))) throw problem('forbidden');
      await c.query(
        `UPDATE v3_scripts SET zone = $2, group_id = $3, updated_at = $4::timestamptz WHERE id = ANY($1::text[])`,
        [rows.map(r => r.id), targetZone, gid, stamp()]
      );
      const version = await bumpVersion(c);
      return { version, moved: rows.length };
    });
  }

  async function deleteItems(user, { ids }) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 200) throw problem('invalid-request');
    const cleanIds = [...new Set(ids.map(x => String(x || '').trim()))];
    if (cleanIds.some(id => !ITEM_ID.test(id))) throw problem('invalid-request');
    await ensure();
    return pools.withAdminTx(async c => {
      const rows = (await c.query(`SELECT id, zone FROM v3_scripts WHERE id = ANY($1::text[])`, [cleanIds])).rows;
      if (!rows.length) throw problem('not-found');
      if (rows.some(r => !canWriteZone(user, r.zone))) throw problem('forbidden');
      await c.query(`DELETE FROM v3_scripts WHERE id = ANY($1::text[])`, [rows.map(r => r.id)]);
      const version = await bumpVersion(c);
      return { version, deleted: rows.length };
    });
  }

  return {
    isPgLive: true,
    list,
    createGroup,
    updateGroup,
    deleteGroup,
    saveItem,
    togglePin,
    recordUse,
    moveItems,
    deleteItems,
    getVersion,
    close() {},
  };
}

module.exports = { createPgScriptsStore };
