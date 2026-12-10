'use strict';

// Standalone high-frequency Scripts Library (public zone + employee folders) backed by central /data/scripts.db.
// Partition & write permissions match materials-store.cjs 1-to-1:
// - Global reachability for all signed-in business users (view, search, copy, fill, send in WhatsApp & Email).
// - Write permissions: every business user can manage the public zone AND their own folder; supervisors/admins
//   can manage all zones. Any business user may bump useCount when sending/filling a script.
// - Automatically migrates any legacy type='text' rows out of materials.db once on first open (100% lossless).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { userZone, canWriteZone } = require('./materials-store.cjs');

const MAX_GROUPS = 500;
const MAX_ITEMS = 3000;
const MAX_TITLE = 80;
const MAX_BODY = 4000;
const MAX_SUMMARY = 300;
const MAX_GROUP_NAME = 30;
const MAX_GROUP_NOTE = 120;
const ZONE_ID = /^(public|[a-z0-9][a-z0-9_-]{0,39})$/;
const GROUP_ID = /^sg_[a-z0-9]{6,32}$/;
const ITEM_ID = /^scr_[a-z0-9]{6,32}$/;
const SHORTCUT_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;

const problem = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra });

function safeChmod(target, mode) {
  try { fs.chmodSync(target, mode); } catch {}
}

function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function cleanShortcut(raw) {
  const s = String(raw || '').trim().replace(/^\/+/, '').toLowerCase();
  if (!s) return '';
  if (!SHORTCUT_RE.test(s)) throw problem('invalid-shortcut');
  return s;
}

function openScripts({ dir, now = () => Date.now() }) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dbPath = path.join(dir, 'scripts.db');
  const db = new DatabaseSync(dbPath);
  safeChmod(dbPath, 0o600);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS script_meta (
      key TEXT PRIMARY KEY,
      val TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS script_groups (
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
    CREATE TABLE IF NOT EXISTS scripts (
      id TEXT PRIMARY KEY,
      zone TEXT NOT NULL,
      group_id TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      cn_summary TEXT NOT NULL DEFAULT '',
      shortcut TEXT NOT NULL DEFAULT '',
      pinned INTEGER NOT NULL DEFAULT 0,
      use_count INTEGER NOT NULL DEFAULT 0,
      last_used_at TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL,
      created_by_name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_scripts_zone_rank ON scripts(zone, pinned DESC, use_count DESC, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_script_groups_zone ON script_groups(zone, name);
  `);
  db.prepare("INSERT OR IGNORE INTO script_meta (key, val) VALUES ('version', '1')").run();

  const stamp = () => new Date(now()).toISOString();
  const getVersion = () => Number(db.prepare("SELECT val FROM script_meta WHERE key = 'version'").get()?.val || 1);
  const bumpVersion = () => {
    const next = getVersion() + 1;
    db.prepare("INSERT INTO script_meta (key, val) VALUES ('version', ?) ON CONFLICT(key) DO UPDATE SET val = excluded.val").run(String(next));
    return next;
  };

  // Lossless one-time migration of any legacy type='text' entries from materials.db -> scripts.db
  function migrateLegacyTextMaterials() {
    const done = db.prepare("SELECT val FROM script_meta WHERE key = 'migrated_mat_text'").get()?.val;
    if (done === '1') return 0;
    const matPath = path.join(dir, 'materials.db');
    if (!fs.existsSync(matPath)) {
      db.prepare("INSERT OR REPLACE INTO script_meta (key, val) VALUES ('migrated_mat_text', '1')").run();
      return 0;
    }
    let mdb = null;
    let migrated = 0;
    try {
      mdb = new DatabaseSync(matPath);
      mdb.exec('PRAGMA busy_timeout = 3000');
      const hasTbl = mdb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='materials'").get();
      if (!hasTbl) {
        db.prepare("INSERT OR REPLACE INTO script_meta (key, val) VALUES ('migrated_mat_text', '1')").run();
        return 0;
      }
      const rows = mdb.prepare("SELECT * FROM materials WHERE type = 'text' ORDER BY created_at ASC").all();
      if (rows.length > 0) {
        const matGroups = new Map();
        try {
          for (const g of mdb.prepare('SELECT id, zone, name, note, created_by, created_by_name, created_at, updated_at FROM material_groups').all()) {
            matGroups.set(g.id, g);
          }
        } catch {}
        const ensureGroup = (zone, matGroupId) => {
          if (!matGroupId) return '';
          const mg = matGroups.get(matGroupId);
          if (!mg || !mg.name) return '';
          const hit = db.prepare('SELECT id FROM script_groups WHERE zone = ? AND lower(name) = lower(?)').get(zone, mg.name);
          if (hit) return hit.id;
          const sgId = makeId('sg');
          const at = mg.created_at || stamp();
          db.prepare(`
            INSERT INTO script_groups (id, zone, name, note, created_by, created_by_name, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `).run(sgId, zone, String(mg.name).slice(0, MAX_GROUP_NAME), String(mg.note || '').slice(0, MAX_GROUP_NOTE), mg.created_by || 'system', mg.created_by_name || '系统迁移', at, mg.updated_at || at);
          return sgId;
        };
        const ins = db.prepare(`
          INSERT INTO scripts (id, zone, group_id, title, body, cn_summary, shortcut, pinned, use_count, last_used_at, created_by, created_by_name, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, '', '', 0, 0, '', ?, ?, ?, ?)
        `);
        const del = mdb.prepare('DELETE FROM materials WHERE id = ?');
        for (const r of rows) {
          const z = ZONE_ID.test(String(r.zone || '')) ? String(r.zone) : 'public';
          const title = String(r.title || '').trim().slice(0, MAX_TITLE);
          const body = String(r.body || '').trim().slice(0, MAX_BODY);
          if (!title || !body) continue;
          const gid = ensureGroup(z, r.group_id);
          const sid = makeId('scr');
          const cAt = r.created_at || stamp();
          const uAt = r.updated_at || cAt;
          ins.run(sid, z, gid, title, body, r.created_by || 'system', r.created_by_name || '系统迁移', cAt, uAt);
          del.run(r.id);
          migrated += 1;
        }
        if (migrated > 0) {
          try {
            const mv = Number(mdb.prepare("SELECT val FROM material_meta WHERE key = 'version'").get()?.val || 1);
            mdb.prepare("INSERT INTO material_meta (key, val) VALUES ('version', ?) ON CONFLICT(key) DO UPDATE SET val = excluded.val").run(String(mv + 1));
          } catch {}
          bumpVersion();
        }
      }
      db.prepare("INSERT OR REPLACE INTO script_meta (key, val) VALUES ('migrated_mat_text', '1')").run();
    } catch {
      // Non-fatal: retry on next open if materials.db was busy
    } finally {
      try { mdb?.close?.(); } catch {}
    }
    return migrated;
  }

  migrateLegacyTextMaterials();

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
      title: r.title,
      body: r.body,
      cnSummary: r.cn_summary || '',
      shortcut: r.shortcut || '',
      pinned: Boolean(r.pinned),
      useCount: Number(r.use_count) || 0,
      lastUsedAt: r.last_used_at || '',
      createdBy: r.created_by,
      createdByName: r.created_by_name,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  function list(user, users = []) {
    const version = getVersion();
    const groups = db.prepare('SELECT * FROM script_groups ORDER BY zone ASC, created_at ASC').all().map(rowToGroup);
    const items = db.prepare('SELECT * FROM scripts ORDER BY pinned DESC, use_count DESC, updated_at DESC, id DESC').all().map(rowToItem);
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

  function createGroup(user, { zone, name, note = '' }) {
    const z = String(zone || '').trim().toLowerCase();
    const n = String(name || '').trim();
    const nt = String(note || '').trim().slice(0, MAX_GROUP_NOTE);
    if (!ZONE_ID.test(z) || !n || n.length > MAX_GROUP_NAME) throw problem('invalid-request');
    if (!canWriteZone(user, z)) throw problem('forbidden');
    const total = db.prepare('SELECT COUNT(*) AS c FROM script_groups').get().c;
    if (total >= MAX_GROUPS) throw problem('limit-reached');
    const dup = db.prepare('SELECT 1 FROM script_groups WHERE zone = ? AND lower(name) = lower(?)').get(z, n);
    if (dup) throw problem('duplicate-name');
    const id = makeId('sg'), at = stamp();
    db.prepare(`
      INSERT INTO script_groups (id, zone, name, note, created_by, created_by_name, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, z, n, nt, user.username, user.name || user.username, at, at);
    const version = bumpVersion();
    return { version, group: rowToGroup(db.prepare('SELECT * FROM script_groups WHERE id = ?').get(id)) };
  }

  function updateGroup(user, { id, name, note = '' }) {
    const gid = String(id || '').trim();
    const n = String(name || '').trim();
    const nt = String(note || '').trim().slice(0, MAX_GROUP_NOTE);
    if (!GROUP_ID.test(gid) || !n || n.length > MAX_GROUP_NAME) throw problem('invalid-request');
    const existing = db.prepare('SELECT * FROM script_groups WHERE id = ?').get(gid);
    if (!existing) throw problem('not-found');
    if (!canWriteZone(user, existing.zone)) throw problem('forbidden');
    const dup = db.prepare('SELECT 1 FROM script_groups WHERE zone = ? AND lower(name) = lower(?) AND id != ?').get(existing.zone, n, gid);
    if (dup) throw problem('duplicate-name');
    const at = stamp();
    db.prepare('UPDATE script_groups SET name = ?, note = ?, updated_at = ? WHERE id = ?').run(n, nt, at, gid);
    const version = bumpVersion();
    return { version, group: rowToGroup(db.prepare('SELECT * FROM script_groups WHERE id = ?').get(gid)) };
  }

  function deleteGroup(user, { id }) {
    const gid = String(id || '').trim();
    if (!GROUP_ID.test(gid)) throw problem('invalid-request');
    const existing = db.prepare('SELECT * FROM script_groups WHERE id = ?').get(gid);
    if (!existing) throw problem('not-found');
    if (!canWriteZone(user, existing.zone)) throw problem('forbidden');
    const used = db.prepare('SELECT 1 FROM scripts WHERE group_id = ? LIMIT 1').get(gid);
    if (used) throw problem('group-not-empty');
    db.prepare('DELETE FROM script_groups WHERE id = ?').run(gid);
    const version = bumpVersion();
    return { version, deleted: gid };
  }

  function saveItem(user, meta = {}) {
    const editId = meta.id ? String(meta.id).trim() : '';
    const existing = editId ? (ITEM_ID.test(editId) ? db.prepare('SELECT * FROM scripts WHERE id = ?').get(editId) : null) : null;
    if (editId && !existing) throw problem('not-found');
    if (existing && !canWriteZone(user, existing.zone)) throw problem('forbidden');

    const zone = String(meta.zone || existing?.zone || '').trim().toLowerCase();
    if (!ZONE_ID.test(zone)) throw problem('invalid-request');
    if (!canWriteZone(user, zone)) throw problem('forbidden');

    const title = String(meta.title || '').trim();
    if (!title || title.length > MAX_TITLE) throw problem('invalid-request');

    const body = String(meta.body ?? '').trim();
    if (!body) throw problem('invalid-request');
    if (body.length > MAX_BODY) throw problem('too-long');

    const cnSummary = String(meta.cnSummary ?? existing?.cn_summary ?? '').trim().slice(0, MAX_SUMMARY);
    const shortcut = meta.shortcut !== undefined ? cleanShortcut(meta.shortcut) : (existing?.shortcut || '');
    const pinned = meta.pinned !== undefined ? (meta.pinned ? 1 : 0) : (existing ? Number(existing.pinned) : 0);

    const groupId = String(meta.groupId ?? '').trim();
    if (groupId) {
      if (!GROUP_ID.test(groupId)) throw problem('invalid-request');
      const g = db.prepare('SELECT zone FROM script_groups WHERE id = ?').get(groupId);
      if (!g || g.zone !== zone) throw problem('invalid-request');
    }

    if (!existing) {
      const total = db.prepare('SELECT COUNT(*) AS c FROM scripts').get().c;
      if (total >= MAX_ITEMS) throw problem('limit-reached');
    }

    const id = existing ? existing.id : makeId('scr');
    const at = stamp();
    if (existing) {
      db.prepare(`
        UPDATE scripts
        SET zone = ?, group_id = ?, title = ?, body = ?, cn_summary = ?, shortcut = ?, pinned = ?, updated_at = ?
        WHERE id = ?
      `).run(zone, groupId, title, body, cnSummary, shortcut, pinned, at, id);
    } else {
      db.prepare(`
        INSERT INTO scripts (id, zone, group_id, title, body, cn_summary, shortcut, pinned, use_count, last_used_at, created_by, created_by_name, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, '', ?, ?, ?, ?)
      `).run(id, zone, groupId, title, body, cnSummary, shortcut, pinned, user.username, user.name || user.username, at, at);
    }
    const version = bumpVersion();
    return { version, item: rowToItem(db.prepare('SELECT * FROM scripts WHERE id = ?').get(id)) };
  }

  function togglePin(user, { id, pinned }) {
    const sid = String(id || '').trim();
    if (!ITEM_ID.test(sid)) throw problem('invalid-request');
    const existing = db.prepare('SELECT * FROM scripts WHERE id = ?').get(sid);
    if (!existing) throw problem('not-found');
    if (!canWriteZone(user, existing.zone)) throw problem('forbidden');
    const nextPinned = pinned === undefined ? (existing.pinned ? 0 : 1) : (pinned ? 1 : 0);
    db.prepare('UPDATE scripts SET pinned = ?, updated_at = ? WHERE id = ?').run(nextPinned, stamp(), sid);
    const version = bumpVersion();
    return { version, item: rowToItem(db.prepare('SELECT * FROM scripts WHERE id = ?').get(sid)) };
  }

  function recordUse(user, { id }) {
    if (!user) throw problem('forbidden');
    const sid = String(id || '').trim();
    if (!ITEM_ID.test(sid)) throw problem('invalid-request');
    const existing = db.prepare('SELECT * FROM scripts WHERE id = ?').get(sid);
    if (!existing) throw problem('not-found');
    const at = stamp();
    db.prepare('UPDATE scripts SET use_count = use_count + 1, last_used_at = ? WHERE id = ?').run(at, sid);
    const version = bumpVersion();
    return { version, item: rowToItem(db.prepare('SELECT * FROM scripts WHERE id = ?').get(sid)) };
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
      const g = db.prepare('SELECT zone FROM script_groups WHERE id = ?').get(gid);
      if (!g || g.zone !== targetZone) throw problem('invalid-request');
    }
    const rows = cleanIds.map(id => db.prepare('SELECT id, zone FROM scripts WHERE id = ?').get(id)).filter(Boolean);
    if (!rows.length) throw problem('not-found');
    if (rows.some(r => !canWriteZone(user, r.zone))) throw problem('forbidden');
    const at = stamp();
    const stmt = db.prepare('UPDATE scripts SET zone = ?, group_id = ?, updated_at = ? WHERE id = ?');
    for (const r of rows) stmt.run(targetZone, gid, at, r.id);
    const version = bumpVersion();
    return { version, moved: rows.length };
  }

  function deleteItems(user, { ids }) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 200) throw problem('invalid-request');
    const cleanIds = [...new Set(ids.map(x => String(x || '').trim()))];
    if (cleanIds.some(id => !ITEM_ID.test(id))) throw problem('invalid-request');
    const rows = cleanIds.map(id => db.prepare('SELECT id, zone FROM scripts WHERE id = ?').get(id)).filter(Boolean);
    if (!rows.length) throw problem('not-found');
    if (rows.some(r => !canWriteZone(user, r.zone))) throw problem('forbidden');
    const stmt = db.prepare('DELETE FROM scripts WHERE id = ?');
    for (const r of rows) stmt.run(r.id);
    const version = bumpVersion();
    return { version, deleted: rows.length };
  }

  return {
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
    close: () => db.close(),
  };
}

module.exports = { openScripts, cleanShortcut, MAX_BODY, MAX_TITLE, MAX_SUMMARY };
