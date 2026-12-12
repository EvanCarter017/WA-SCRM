'use strict';

/**
 * WA-SCRM Wave M4A: PostgreSQL 16 Live Materials Library Store (`pg-materials-store.cjs`).
 *
 * Drop-in async replacement for `/data/materials.db` (`materials-store.cjs`).
 * Persists `v3_material_groups` and `v3_materials` metadata directly in PostgreSQL 16
 * while keeping binary blobs safely in `<dir>/materials-files/` (object-storage layout).
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  MAX_THUMB_BYTES,
  INLINE_MIMES,
  userZone,
  canWriteZone,
  sniffMaterialFile,
} = require('../materials-store.cjs');
const { cleanPgText } = require('./pg-json.cjs');

const MAX_GROUPS = 500;
const MAX_ITEMS = 2000;
const MAX_TITLE = 80;
const MAX_BODY = 4000;
const MAX_GROUP_NAME = 30;
const MAX_GROUP_NOTE = 120;
const ZONE_ID = /^(public|[a-z0-9][a-z0-9_-]{0,39})$/;
const GROUP_ID = /^mg_[a-z0-9]{6,32}$/;
const ITEM_ID = /^mat_[a-z0-9]{6,32}$/;
const VALID_TYPES = new Set(['image', 'document', 'video', 'audio', 'rich']);
const BLOCKED_DECLARED = /^(text\/html|image\/svg\+xml|application\/xhtml\+xml|application\/javascript|text\/javascript)$/i;
const VERSION_KEY = 'materials_version';

const problem = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra });
const makeId = prefix => `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
const isoStr = v => (v instanceof Date ? v.toISOString() : String(v || ''));

function safeChmod(target, mode) {
  try { fs.chmodSync(target, mode); } catch {}
}

function cleanFileName(raw) {
  const base = path.basename(String(raw || '').replace(/\\/g, '/')).replace(/[\x00-\x1f\x7f"<>|:*?]/g, '').trim();
  return (base || 'file').slice(0, 120);
}

function sniffThumb(bytes, declaredMime = '') {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > MAX_THUMB_BYTES) return '';
  try {
    return sniffMaterialFile(bytes, declaredMime, 'image');
  } catch {
    return '';
  }
}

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
  const fSize = Number(r.size) || 0;
  const tSize = Number(r.thumb_size) || 0;
  return {
    id: r.id,
    zone: r.zone,
    groupId: r.group_id || '',
    type: r.type,
    title: r.title,
    body: r.body || '',
    fileName: r.file_name || '',
    fileMime: r.mime || '',
    fileSize: fSize,
    fileSha: r.sha256 || '',
    hasFile: Boolean(r.file_name && fSize > 0),
    hasThumb: Boolean(r.thumb_mime && tSize > 0),
    createdBy: r.created_by,
    createdByName: r.created_by_name,
    createdAt: isoStr(r.created_at),
    updatedAt: isoStr(r.updated_at),
  };
}

function createPgMaterialsStore({ dir, pgBridge, now = () => Date.now() }) {
  if (!pgBridge?.pools) throw new Error('pg-materials-store requires an initialized pgBridge');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filesDir = path.join(dir, 'materials-files');
  fs.mkdirSync(filesDir, { recursive: true, mode: 0o700 });
  const pools = pgBridge.pools;
  const stamp = () => new Date(now()).toISOString();

  async function ensure() {
    await pgBridge.ensureReady();
  }

  function filePathOf(id) {
    if (!ITEM_ID.test(id)) throw problem('invalid-request');
    return path.join(filesDir, `${id}.bin`);
  }

  function thumbPathOf(id) {
    if (!ITEM_ID.test(id)) throw problem('invalid-request');
    return path.join(filesDir, `${id}.thumb`);
  }

  function writeBinaryAtomic(id, bytes, target = filePathOf(id)) {
    const tmp = `${target}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, bytes, { mode: 0o600 });
    fs.renameSync(tmp, target);
    safeChmod(target, 0o600);
  }

  function removeBinary(id) {
    try { fs.unlinkSync(filePathOf(id)); } catch {}
  }

  function removeThumb(id) {
    try { fs.unlinkSync(thumbPathOf(id)); } catch {}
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
      pools.adminPool.query(`SELECT * FROM v3_material_groups ORDER BY zone ASC, created_at ASC`),
      pools.adminPool.query(`SELECT * FROM v3_materials WHERE type <> 'text' ORDER BY updated_at DESC, id DESC`),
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
      { id: 'public', name: '公共素材区', ownerName: '全员共享', kind: 'public', isMine: false, editable: true, itemCount: counts.get('public') || 0 },
      ...[...myFolder, ...otherFolders].map(f => ({
        id: f.id,
        name: f.id === myZone ? `我的文件夹（${f.ownerName}）` : `${f.ownerName}的文件夹`,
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
      const total = Number((await c.query(`SELECT COUNT(*)::int AS c FROM v3_material_groups`)).rows[0]?.c || 0);
      if (total >= MAX_GROUPS) throw problem('limit-reached');
      const dup = await c.query(`SELECT 1 FROM v3_material_groups WHERE zone = $1 AND lower(name) = lower($2)`, [z, n]);
      if (dup.rows.length) throw problem('duplicate-name');
      const id = makeId('mg'), at = stamp();
      const ins = await c.query(
        `INSERT INTO v3_material_groups (id, zone, name, note, created_by, created_by_name, created_at, updated_at)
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
      const existing = (await c.query(`SELECT * FROM v3_material_groups WHERE id = $1`, [gid])).rows[0];
      if (!existing) throw problem('not-found');
      if (!canWriteZone(user, existing.zone)) throw problem('forbidden');
      const dup = await c.query(`SELECT 1 FROM v3_material_groups WHERE zone = $1 AND lower(name) = lower($2) AND id <> $3`, [existing.zone, n, gid]);
      if (dup.rows.length) throw problem('duplicate-name');
      const upd = await c.query(
        `UPDATE v3_material_groups SET name = $2, note = $3, updated_at = $4::timestamptz WHERE id = $1 RETURNING *`,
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
      const existing = (await c.query(`SELECT * FROM v3_material_groups WHERE id = $1`, [gid])).rows[0];
      if (!existing) throw problem('not-found');
      if (!canWriteZone(user, existing.zone)) throw problem('forbidden');
      const used = await c.query(`SELECT 1 FROM v3_materials WHERE group_id = $1 LIMIT 1`, [gid]);
      if (used.rows.length) throw problem('group-not-empty');
      await c.query(`DELETE FROM v3_material_groups WHERE id = $1`, [gid]);
      const version = await bumpVersion(c);
      return { version, deleted: gid };
    });
  }

  async function saveItem(user, meta, fileBytes = null, thumbBytes = null) {
    const editId = meta.id ? String(meta.id).trim() : '';
    await ensure();
    return pools.withAdminTx(async c => {
      const existing = editId ? (ITEM_ID.test(editId) ? (await c.query(`SELECT * FROM v3_materials WHERE id = $1`, [editId])).rows[0] : null) : null;
      if (editId && !existing) throw problem('not-found');
      if (existing && !canWriteZone(user, existing.zone)) throw problem('forbidden');

      const zone = String(meta.zone || existing?.zone || '').trim().toLowerCase();
      if (!ZONE_ID.test(zone)) throw problem('invalid-request');
      if (!canWriteZone(user, zone)) throw problem('forbidden');

      const type = String(meta.type || existing?.type || '').trim();
      if (!VALID_TYPES.has(type)) throw problem('invalid-request');

      const title = cleanPgText(String(meta.title || '').trim());
      if (!title || title.length > MAX_TITLE) throw problem('invalid-request');

      const body = cleanPgText(String(meta.body ?? '').trim());
      if (body.length > MAX_BODY) throw problem('too-long');

      const groupId = String(meta.groupId ?? '').trim();
      if (groupId) {
        if (!GROUP_ID.test(groupId)) throw problem('invalid-request');
        const g = (await c.query(`SELECT zone FROM v3_material_groups WHERE id = $1`, [groupId])).rows[0];
        if (!g || g.zone !== zone) throw problem('invalid-request');
      }

      const hasNewFile = Buffer.isBuffer(fileBytes) && fileBytes.length > 0;
      let fileName = existing?.file_name || '';
      let fileMime = existing?.mime || '';
      let fileSize = Number(existing?.size) || 0;
      let fileSha = existing?.sha256 || '';
      let thumbMime = existing?.thumb_mime || '';
      let thumbSize = Number(existing?.thumb_size) || 0;
      let writeThumb = false;
      let clearThumb = false;

      if (hasNewFile) {
        fileMime = sniffMaterialFile(fileBytes, meta.fileType || '', type);
        fileName = cleanPgText(cleanFileName(meta.fileName || 'file'));
        fileSize = fileBytes.length;
        fileSha = crypto.createHash('sha256').update(fileBytes).digest('hex');
        const validThumb = (type === 'image' || type === 'rich') ? sniffThumb(thumbBytes, meta.thumbType || '') : '';
        if (validThumb) {
          thumbMime = validThumb;
          thumbSize = thumbBytes.length;
          writeThumb = true;
        } else {
          thumbMime = '';
          thumbSize = 0;
          clearThumb = true;
        }
      } else if (!existing || !existing.file_name || !Number(existing.size)) {
        throw problem('invalid-file');
      } else if (existing.type !== type) {
        const m = existing.mime || '';
        if ((type === 'image' || type === 'rich') && !m.startsWith('image/')) throw problem('invalid-file');
        if (type === 'video' && !m.startsWith('video/')) throw problem('invalid-file');
        if (type === 'audio' && !m.startsWith('audio/')) throw problem('invalid-file');
      }

      if (!existing) {
        const total = Number((await c.query(`SELECT COUNT(*)::int AS c FROM v3_materials`)).rows[0]?.c || 0);
        if (total >= MAX_ITEMS) throw problem('limit-reached');
      }

      const id = existing ? existing.id : makeId('mat');
      const at = stamp();
      const storageKey = fileSize > 0 ? `${id}.bin` : '';
      const thumbKey = thumbSize > 0 ? `${id}.thumb` : '';

      if (hasNewFile) writeBinaryAtomic(id, fileBytes);
      if (writeThumb) writeBinaryAtomic(id, thumbBytes, thumbPathOf(id));
      let row;
      try {
        if (existing) {
          row = (await c.query(
            `UPDATE v3_materials
             SET zone = $2, group_id = $3, type = $4, title = $5, body = $6,
                 file_name = $7, mime = $8, size = $9, storage_key = $10, thumb_key = $11,
                 thumb_mime = $12, thumb_size = $13, sha256 = $14, updated_at = $15::timestamptz
             WHERE id = $1 RETURNING *`,
            [id, zone, groupId, type, title, body, fileName, fileMime, fileSize, storageKey, thumbKey, thumbMime, thumbSize, fileSha, at]
          )).rows[0];
        } else {
          row = (await c.query(
            `INSERT INTO v3_materials
               (id, zone, group_id, type, title, body, file_name, mime, size, storage_key, thumb_key, thumb_mime, thumb_size, sha256, created_by, created_by_name, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::timestamptz, $17::timestamptz) RETURNING *`,
            [id, zone, groupId, type, title, body, fileName, fileMime, fileSize, storageKey, thumbKey, thumbMime, thumbSize, fileSha, cleanPgText(user.username), cleanPgText(user.name || user.username), at]
          )).rows[0];
        }
      } catch (error) {
        if (!existing && hasNewFile) removeBinary(id);
        if (!existing && writeThumb) removeThumb(id);
        throw error;
      }
      if (clearThumb) removeThumb(id);
      const version = await bumpVersion(c);
      return { version, item: rowToItem(row) };
    });
  }

  async function saveThumb(id, thumbBytes, declaredMime = '') {
    const mid = String(id || '').trim();
    if (!ITEM_ID.test(mid)) throw problem('invalid-request');
    await ensure();
    return pools.withAdminTx(async c => {
      const row = (await c.query(`SELECT * FROM v3_materials WHERE id = $1`, [mid])).rows[0];
      if (!row || !row.file_name || Number(row.size) <= 0) throw problem('not-found');
      const mime = sniffThumb(thumbBytes, declaredMime);
      if (!mime) throw problem('invalid-file');
      writeBinaryAtomic(mid, thumbBytes, thumbPathOf(mid));
      const upd = (await c.query(
        `UPDATE v3_materials SET thumb_key = $2, thumb_mime = $3, thumb_size = $4 WHERE id = $1 RETURNING *`,
        [mid, `${mid}.thumb`, mime, thumbBytes.length]
      )).rows[0];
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
        const g = (await c.query(`SELECT zone FROM v3_material_groups WHERE id = $1`, [gid])).rows[0];
        if (!g || g.zone !== targetZone) throw problem('invalid-request');
      }
      const rows = (await c.query(`SELECT id, zone FROM v3_materials WHERE id = ANY($1::text[])`, [cleanIds])).rows;
      if (!rows.length) throw problem('not-found');
      if (rows.some(r => !canWriteZone(user, r.zone))) throw problem('forbidden');
      await c.query(
        `UPDATE v3_materials SET zone = $2, group_id = $3, updated_at = $4::timestamptz WHERE id = ANY($1::text[])`,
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
      const rows = (await c.query(`SELECT id, zone, size FROM v3_materials WHERE id = ANY($1::text[])`, [cleanIds])).rows;
      if (!rows.length) throw problem('not-found');
      if (rows.some(r => !canWriteZone(user, r.zone))) throw problem('forbidden');
      await c.query(`DELETE FROM v3_materials WHERE id = ANY($1::text[])`, [rows.map(r => r.id)]);
      for (const r of rows) {
        if (Number(r.size) > 0) removeBinary(r.id);
        removeThumb(r.id);
      }
      const version = await bumpVersion(c);
      return { version, deleted: rows.length };
    });
  }

  async function readMeta(id) {
    const mid = String(id || '').trim();
    if (!ITEM_ID.test(mid)) return null;
    await ensure();
    const r = (await pools.adminPool.query(`SELECT id, file_name, mime AS file_mime, size AS file_size FROM v3_materials WHERE id = $1`, [mid])).rows[0];
    return r || null;
  }

  async function readFile(id, { thumb = false } = {}) {
    const mid = String(id || '').trim();
    if (!ITEM_ID.test(mid)) throw problem('invalid-request');
    await ensure();
    const row = (await pools.adminPool.query(`SELECT * FROM v3_materials WHERE id = $1`, [mid])).rows[0];
    if (!row || !row.file_name || Number(row.size) <= 0) throw problem('not-found');
    if (thumb && row.thumb_mime && Number(row.thumb_size) > 0) {
      const tp = thumbPathOf(mid);
      if (fs.existsSync(tp)) {
        return {
          bytes: fs.readFileSync(tp),
          mime: row.thumb_mime,
          inline: true,
          fileName: row.file_name,
          sha: row.sha256,
          isThumb: true,
        };
      }
    }
    const fp = filePathOf(mid);
    if (!fs.existsSync(fp)) throw problem('not-found');
    const bytes = fs.readFileSync(fp);
    const mime = row.mime || 'application/octet-stream';
    const inline = INLINE_MIMES.has(mime);
    return {
      bytes,
      mime: inline ? mime : (BLOCKED_DECLARED.test(mime) ? 'application/octet-stream' : mime),
      inline,
      fileName: row.file_name,
      sha: row.sha256,
      isThumb: false,
    };
  }

  return {
    isPgLive: true,
    list,
    createGroup,
    updateGroup,
    deleteGroup,
    saveItem,
    saveThumb,
    moveItems,
    deleteItems,
    readFile,
    readMeta,
    getVersion,
    close() {},
  };
}

module.exports = { createPgMaterialsStore };
