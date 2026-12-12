// Shared materials library (public zone + employee folders) backed by SQLite and real binary files in /data.
// Reachability is global for every signed-in user (view, search, preview, download, send to WhatsApp).
// Write permissions: every signed-in user can manage the public zone AND their own folder; supervisors/admins
// can manage the public zone, their own folder, and help organize any employee folder.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { mediaKind } = require('./openwa-link.cjs');

const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_THUMB_BYTES = 512 * 1024;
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
const INLINE_MIMES = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp',
  'video/mp4', 'video/webm',
  'audio/ogg', 'audio/mpeg', 'audio/aac', 'audio/mp4', 'audio/wav', 'audio/webm',
  'application/pdf',
]);
const BLOCKED_DECLARED = /^(text\/html|image\/svg\+xml|application\/xhtml\+xml|application\/javascript|text\/javascript)$/i;

const problem = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra });

function safeChmod(target, mode) {
  try { fs.chmodSync(target, mode); } catch {}
}

function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function cleanFileName(raw) {
  const base = path.basename(String(raw || '').replace(/\\/g, '/')).replace(/[\x00-\x1f\x7f"<>|:*?]/g, '').trim();
  return (base || 'file').slice(0, 120);
}

function userZone(user) {
  const raw = user?.role === 'agent' && user.site ? user.site : (user?.site || user?.username || '');
  const id = String(raw).trim().toLowerCase();
  return ZONE_ID.test(id) && id !== 'public' ? id : 'public';
}

function canWriteZone(user, zone) {
  if (!user || !ZONE_ID.test(zone)) return false;
  if (zone === 'public') return true;
  if (user.role === 'supervisor' || user.role === 'admin') return true;
  return zone === userZone(user);
}

function sniffMaterialFile(bytes, declaredMime = '', type = 'document') {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw problem('invalid-file');
  if (bytes.length > MAX_FILE_BYTES) throw problem('too-long');
  const declared = String(declaredMime || '').split(';')[0].trim().toLowerCase();
  const isPdf = bytes.length >= 5 && bytes.subarray(0, 5).toString('latin1') === '%PDF-';
  const kind = isPdf ? 'application/pdf' : mediaKind(bytes, declared);
  if (type === 'image' || type === 'rich') {
    if (!kind || !kind.startsWith('image/')) throw problem('invalid-file');
    return kind;
  }
  if (type === 'video') {
    if (!kind || !kind.startsWith('video/')) throw problem('invalid-file');
    return kind;
  }
  if (type === 'audio') {
    if (!kind || !kind.startsWith('audio/')) throw problem('invalid-file');
    return kind;
  }
  // document: allow PDF, verified media, or safe binary/office documents; never allow active web scripts inline.
  if (kind) return kind;
  if (declared && !BLOCKED_DECLARED.test(declared) && /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(declared) && declared.length <= 100) {
    return declared;
  }
  return 'application/octet-stream';
}

function openMaterials({ dir, now = () => Date.now() }) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filesDir = path.join(dir, 'materials-files');
  fs.mkdirSync(filesDir, { recursive: true, mode: 0o700 });
  const dbPath = path.join(dir, 'materials.db');
  const db = new DatabaseSync(dbPath);
  safeChmod(dbPath, 0o600);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS material_meta (
      key TEXT PRIMARY KEY,
      val TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS material_groups (
      id TEXT PRIMARY KEY,
      zone TEXT NOT NULL,
      name TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL,
      created_by_name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(zone, name)
    );
    CREATE TABLE IF NOT EXISTS materials (
      id TEXT PRIMARY KEY,
      zone TEXT NOT NULL,
      group_id TEXT NOT NULL DEFAULT '',
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      file_name TEXT NOT NULL DEFAULT '',
      file_mime TEXT NOT NULL DEFAULT '',
      file_size INTEGER NOT NULL DEFAULT 0,
      file_sha TEXT NOT NULL DEFAULT '',
      thumb_mime TEXT NOT NULL DEFAULT '',
      thumb_size INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL,
      created_by_name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_materials_zone ON materials(zone, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_material_groups_zone ON material_groups(zone, name);
  `);
  const matCols = new Set(db.prepare('PRAGMA table_info(materials)').all().map(c => c.name));
  if (!matCols.has('thumb_mime')) db.exec("ALTER TABLE materials ADD COLUMN thumb_mime TEXT NOT NULL DEFAULT ''");
  if (!matCols.has('thumb_size')) db.exec('ALTER TABLE materials ADD COLUMN thumb_size INTEGER NOT NULL DEFAULT 0');
  db.prepare("INSERT OR IGNORE INTO material_meta (key, val) VALUES ('version', '1')").run();

  const stamp = () => new Date(now()).toISOString();
  const getVersion = () => Number(db.prepare("SELECT val FROM material_meta WHERE key = 'version'").get()?.val || 1);
  const bumpVersion = () => {
    const next = getVersion() + 1;
    db.prepare("INSERT INTO material_meta (key, val) VALUES ('version', ?) ON CONFLICT(key) DO UPDATE SET val = excluded.val").run(String(next));
    return next;
  };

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
      note: r.note,
      createdBy: r.created_by,
      createdByName: r.created_by_name,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  function rowToItem(r) {
    return {
      id: r.id,
      zone: r.zone,
      groupId: r.group_id,
      type: r.type,
      title: r.title,
      body: r.body,
      fileName: r.file_name,
      fileMime: r.file_mime,
      fileSize: Number(r.file_size) || 0,
      fileSha: r.file_sha,
      hasFile: Boolean(r.file_name && Number(r.file_size) > 0),
      hasThumb: Boolean(r.thumb_mime && Number(r.thumb_size) > 0),
      createdBy: r.created_by,
      createdByName: r.created_by_name,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  function list(user, users = []) {
    const version = getVersion();
    const groups = db.prepare('SELECT * FROM material_groups ORDER BY zone ASC, created_at ASC').all().map(rowToGroup);
    const items = db.prepare("SELECT * FROM materials WHERE type != 'text' ORDER BY updated_at DESC, id DESC").all().map(rowToItem);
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

  function createGroup(user, { zone, name, note = '' }) {
    const z = String(zone || '').trim().toLowerCase();
    const n = String(name || '').trim();
    const nt = String(note || '').trim().slice(0, MAX_GROUP_NOTE);
    if (!ZONE_ID.test(z) || !n || n.length > MAX_GROUP_NAME) throw problem('invalid-request');
    if (!canWriteZone(user, z)) throw problem('forbidden');
    const total = db.prepare('SELECT COUNT(*) AS c FROM material_groups').get().c;
    if (total >= MAX_GROUPS) throw problem('limit-reached');
    const dup = db.prepare('SELECT 1 FROM material_groups WHERE zone = ? AND lower(name) = lower(?)').get(z, n);
    if (dup) throw problem('duplicate-name');
    const id = makeId('mg'), at = stamp();
    db.prepare(`
      INSERT INTO material_groups (id, zone, name, note, created_by, created_by_name, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, z, n, nt, user.username, user.name || user.username, at, at);
    const version = bumpVersion();
    return { version, group: rowToGroup(db.prepare('SELECT * FROM material_groups WHERE id = ?').get(id)) };
  }

  function updateGroup(user, { id, name, note = '' }) {
    const gid = String(id || '').trim();
    const n = String(name || '').trim();
    const nt = String(note || '').trim().slice(0, MAX_GROUP_NOTE);
    if (!GROUP_ID.test(gid) || !n || n.length > MAX_GROUP_NAME) throw problem('invalid-request');
    const existing = db.prepare('SELECT * FROM material_groups WHERE id = ?').get(gid);
    if (!existing) throw problem('not-found');
    if (!canWriteZone(user, existing.zone)) throw problem('forbidden');
    const dup = db.prepare('SELECT 1 FROM material_groups WHERE zone = ? AND lower(name) = lower(?) AND id != ?').get(existing.zone, n, gid);
    if (dup) throw problem('duplicate-name');
    const at = stamp();
    db.prepare('UPDATE material_groups SET name = ?, note = ?, updated_at = ? WHERE id = ?').run(n, nt, at, gid);
    const version = bumpVersion();
    return { version, group: rowToGroup(db.prepare('SELECT * FROM material_groups WHERE id = ?').get(gid)) };
  }

  function deleteGroup(user, { id }) {
    const gid = String(id || '').trim();
    if (!GROUP_ID.test(gid)) throw problem('invalid-request');
    const existing = db.prepare('SELECT * FROM material_groups WHERE id = ?').get(gid);
    if (!existing) throw problem('not-found');
    if (!canWriteZone(user, existing.zone)) throw problem('forbidden');
    const used = db.prepare('SELECT 1 FROM materials WHERE group_id = ? LIMIT 1').get(gid);
    if (used) throw problem('group-not-empty');
    db.prepare('DELETE FROM material_groups WHERE id = ?').run(gid);
    const version = bumpVersion();
    return { version, deleted: gid };
  }

  function saveItem(user, meta, fileBytes = null, thumbBytes = null) {
    const editId = meta.id ? String(meta.id).trim() : '';
    const existing = editId ? (ITEM_ID.test(editId) ? db.prepare('SELECT * FROM materials WHERE id = ?').get(editId) : null) : null;
    if (editId && !existing) throw problem('not-found');
    if (existing && !canWriteZone(user, existing.zone)) throw problem('forbidden');

    const zone = String(meta.zone || existing?.zone || '').trim().toLowerCase();
    if (!ZONE_ID.test(zone)) throw problem('invalid-request');
    if (!canWriteZone(user, zone)) throw problem('forbidden');

    const type = String(meta.type || existing?.type || '').trim();
    if (!VALID_TYPES.has(type)) throw problem('invalid-request');

    const title = String(meta.title || '').trim();
    if (!title || title.length > MAX_TITLE) throw problem('invalid-request');

    const body = String(meta.body ?? '').trim();
    if (body.length > MAX_BODY) throw problem('too-long');
    if (type === 'text' && !body) throw problem('invalid-request');

    const groupId = String(meta.groupId ?? '').trim();
    if (groupId) {
      if (!GROUP_ID.test(groupId)) throw problem('invalid-request');
      const g = db.prepare('SELECT zone FROM material_groups WHERE id = ?').get(groupId);
      if (!g || g.zone !== zone) throw problem('invalid-request');
    }

    const hasNewFile = Buffer.isBuffer(fileBytes) && fileBytes.length > 0;
    let fileName = existing?.file_name || '';
    let fileMime = existing?.file_mime || '';
    let fileSize = Number(existing?.file_size) || 0;
    let fileSha = existing?.file_sha || '';
    let thumbMime = existing?.thumb_mime || '';
    let thumbSize = Number(existing?.thumb_size) || 0;
    let writeThumb = false;
    let clearThumb = false;

    if (type === 'text') {
      fileName = ''; fileMime = ''; fileSize = 0; fileSha = '';
      thumbMime = ''; thumbSize = 0; clearThumb = true;
    } else if (hasNewFile) {
      fileMime = sniffMaterialFile(fileBytes, meta.fileType || '', type);
      fileName = cleanFileName(meta.fileName || 'file');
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
    } else if (!existing || !existing.file_name || !existing.file_size) {
      throw problem('invalid-file');
    } else if (existing.type !== type) {
      // Changing type while keeping old file requires compatibility check against stored MIME.
      const m = existing.file_mime || '';
      if ((type === 'image' || type === 'rich') && !m.startsWith('image/')) throw problem('invalid-file');
      if (type === 'video' && !m.startsWith('video/')) throw problem('invalid-file');
      if (type === 'audio' && !m.startsWith('audio/')) throw problem('invalid-file');
    }

    if (!existing) {
      const total = db.prepare('SELECT COUNT(*) AS c FROM materials').get().c;
      if (total >= MAX_ITEMS) throw problem('limit-reached');
    }

    const id = existing ? existing.id : makeId('mat');
    const at = stamp();

    if (hasNewFile && type !== 'text') writeBinaryAtomic(id, fileBytes);
    if (writeThumb) writeBinaryAtomic(id, thumbBytes, thumbPathOf(id));
    try {
      if (existing) {
        db.prepare(`
          UPDATE materials
          SET zone = ?, group_id = ?, type = ?, title = ?, body = ?, file_name = ?, file_mime = ?, file_size = ?, file_sha = ?, thumb_mime = ?, thumb_size = ?, updated_at = ?
          WHERE id = ?
        `).run(zone, groupId, type, title, body, fileName, fileMime, fileSize, fileSha, thumbMime, thumbSize, at, id);
      } else {
        db.prepare(`
          INSERT INTO materials (id, zone, group_id, type, title, body, file_name, file_mime, file_size, file_sha, thumb_mime, thumb_size, created_by, created_by_name, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, zone, groupId, type, title, body, fileName, fileMime, fileSize, fileSha, thumbMime, thumbSize, user.username, user.name || user.username, at, at);
      }
    } catch (error) {
      if (!existing && hasNewFile) removeBinary(id);
      if (!existing && writeThumb) removeThumb(id);
      throw error;
    }
    if (existing && type === 'text' && existing.file_size > 0) removeBinary(id);
    if (clearThumb) removeThumb(id);
    const version = bumpVersion();
    return { version, item: rowToItem(db.prepare('SELECT * FROM materials WHERE id = ?').get(id)) };
  }

  function saveThumb(id, thumbBytes, declaredMime = '') {
    const mid = String(id || '').trim();
    if (!ITEM_ID.test(mid)) throw problem('invalid-request');
    const row = db.prepare('SELECT * FROM materials WHERE id = ?').get(mid);
    if (!row || !row.file_name || Number(row.file_size) <= 0) throw problem('not-found');
    const mime = sniffThumb(thumbBytes, declaredMime);
    if (!mime) throw problem('invalid-file');
    writeBinaryAtomic(mid, thumbBytes, thumbPathOf(mid));
    db.prepare('UPDATE materials SET thumb_mime = ?, thumb_size = ? WHERE id = ?').run(mime, thumbBytes.length, mid);
    const version = bumpVersion();
    return { version, item: rowToItem(db.prepare('SELECT * FROM materials WHERE id = ?').get(mid)) };
  }

  function moveItems(user, { ids, zone, groupId = '' }) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 200) throw problem('invalid-request');
    const cleanIds = [...new Set(ids.map(x => String(x || '').trim()))];
    if (cleanIds.some(id => !ITEM_ID.test(id))) throw problem('invalid-request');
    const targetZone = String(zone || '').trim().toLowerCase();
    if (!ZONE_ID.test(targetZone)) throw problem('invalid-request');
    if (!canWriteZone(user, targetZone)) throw problem('forbidden');
    const gid = String(groupId || '').trim();
    if (gid) {
      if (!GROUP_ID.test(gid)) throw problem('invalid-request');
      const g = db.prepare('SELECT zone FROM material_groups WHERE id = ?').get(gid);
      if (!g || g.zone !== targetZone) throw problem('invalid-request');
    }
    const rows = cleanIds.map(id => db.prepare('SELECT id, zone FROM materials WHERE id = ?').get(id)).filter(Boolean);
    if (!rows.length) throw problem('not-found');
    if (rows.some(r => !canWriteZone(user, r.zone))) throw problem('forbidden');
    const at = stamp();
    const stmt = db.prepare('UPDATE materials SET zone = ?, group_id = ?, updated_at = ? WHERE id = ?');
    for (const r of rows) stmt.run(targetZone, gid, at, r.id);
    const version = bumpVersion();
    return { version, moved: rows.length };
  }

  function deleteItems(user, { ids }) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 200) throw problem('invalid-request');
    const cleanIds = [...new Set(ids.map(x => String(x || '').trim()))];
    if (cleanIds.some(id => !ITEM_ID.test(id))) throw problem('invalid-request');
    const rows = cleanIds.map(id => db.prepare('SELECT id, zone, file_size FROM materials WHERE id = ?').get(id)).filter(Boolean);
    if (!rows.length) throw problem('not-found');
    if (rows.some(r => !canWriteZone(user, r.zone))) throw problem('forbidden');
    const stmt = db.prepare('DELETE FROM materials WHERE id = ?');
    for (const r of rows) {
      stmt.run(r.id);
      if (Number(r.file_size) > 0) removeBinary(r.id);
      removeThumb(r.id);
    }
    const version = bumpVersion();
    return { version, deleted: rows.length };
  }

  function readFile(id, { thumb = false } = {}) {
    const mid = String(id || '').trim();
    if (!ITEM_ID.test(mid)) throw problem('invalid-request');
    const row = db.prepare('SELECT * FROM materials WHERE id = ?').get(mid);
    if (!row || !row.file_name || Number(row.file_size) <= 0) throw problem('not-found');
    if (thumb && row.thumb_mime && Number(row.thumb_size) > 0) {
      const tp = thumbPathOf(mid);
      if (fs.existsSync(tp)) {
        return {
          bytes: fs.readFileSync(tp),
          mime: row.thumb_mime,
          inline: true,
          fileName: row.file_name,
          sha: row.file_sha,
          isThumb: true,
        };
      }
    }
    const fp = filePathOf(mid);
    if (!fs.existsSync(fp)) throw problem('not-found');
    const bytes = fs.readFileSync(fp);
    const mime = row.file_mime || 'application/octet-stream';
    const inline = INLINE_MIMES.has(mime);
    return {
      bytes,
      mime: inline ? mime : (BLOCKED_DECLARED.test(mime) ? 'application/octet-stream' : mime),
      inline,
      fileName: row.file_name,
      sha: row.file_sha,
      isThumb: false,
    };
  }

  function readMeta(id) {
    const mid = String(id || '').trim();
    if (!ITEM_ID.test(mid)) return null;
    return db.prepare('SELECT id, file_name, file_mime, file_size FROM materials WHERE id = ?').get(mid) || null;
  }

  return {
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
    close: () => db.close(),
  };
}

module.exports = { openMaterials, MAX_FILE_BYTES, MAX_THUMB_BYTES, INLINE_MIMES, userZone, canWriteZone, sniffMaterialFile };
