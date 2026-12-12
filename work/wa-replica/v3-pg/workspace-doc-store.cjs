'use strict';

/**
 * WA-SCRM V3 Stateless PostgreSQL Workspace Document Store.
 * Replaces per-subsite `site-<agent>.db` (`site-data.cjs`) with 0 local SQLite files!
 *
 * Preserves 100% wire compatibility with `/api/data` (`read`, `readSince`, `write` with
 * optimistic locking `baseVersion`, `saveId` idempotency, split lists `customers`/`chatArchives`),
 * while running under PostgreSQL MVCC row locks (`FOR UPDATE` on `v3_workspaces`) + Kernel RLS.
 */

const { sanitizeJsonValue } = require('./pg-json.cjs');
const KEY_RE = /^[A-Za-z][A-Za-z0-9]{0,39}(\/[A-Za-z0-9_.-]{1,80})?$/;
const SAVE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const SPLIT_LISTS = new Set(['customers', 'chatArchives']);
const MAX_VALUE = 16 * 1024 * 1024;

const problem = (code, status = 400, extra = {}) => Object.assign(new Error(code), { code, status, ...extra });
const own = (target, name, value) => Object.defineProperty(target, name, { value, enumerable: true, writable: true, configurable: true });

async function currentVersion(client, workspaceUid) {
  const res = await client.query(
    `SELECT COALESCE(MAX(version), 0)::bigint AS v FROM v3_workspace_saves WHERE workspace_uid = $1`,
    [workspaceUid]
  );
  return Number(res.rows[0]?.v || 0);
}

/**
 * Reads full workspace document (or named top-level fields) under caller's RLS transaction.
 */
async function readWorkspaceDoc(client, workspaceUid, fields = null) {
  const ver = await currentVersion(client, workspaceUid);
  const rows = (await client.query(
    `SELECT key, value_json FROM v3_workspace_docs WHERE workspace_uid = $1 ORDER BY key ASC`,
    [workspaceUid]
  )).rows;
  const data = {};
  for (const row of rows) {
    const slash = row.key.indexOf('/');
    const field = slash >= 0 ? row.key.slice(0, slash) : row.key;
    const id = slash >= 0 ? row.key.slice(slash + 1) : undefined;
    if (fields && !fields.includes(field)) continue;
    if (id === undefined) {
      own(data, field, row.value_json);
    } else if (SPLIT_LISTS.has(field)) {
      if (!Object.hasOwn(data, field)) own(data, field, []);
      if (Array.isArray(data[field])) data[field].push(row.value_json);
    } else {
      if (!Object.hasOwn(data, field)) own(data, field, {});
      if (data[field] && typeof data[field] === 'object') own(data[field], id, row.value_json);
    }
  }
  return { version: ver, data };
}

/**
 * Delta read (`sinceVersion`) matching `site-data.cjs` semantics cleanly.
 */
async function readWorkspaceDocSince(client, workspaceUid, sinceVersion) {
  if (!Number.isInteger(sinceVersion) || sinceVersion < 0) throw problem('invalid-request', 400);
  const current = await currentVersion(client, workspaceUid);
  if (sinceVersion === current) return { version: current, delta: true, changed: {}, removed: [] };
  if (sinceVersion > current) return { ...(await readWorkspaceDoc(client, workspaceUid)), delta: false };
  const saveRows = (await client.query(
    `SELECT version, keys FROM v3_workspace_saves WHERE workspace_uid = $1 AND version > $2 ORDER BY version ASC`,
    [workspaceUid, sinceVersion]
  )).rows;
  if (saveRows.length !== current - sinceVersion || saveRows.some(r => !r.keys || !r.keys.trim() || r.keys === '*')) {
    return { ...(await readWorkspaceDoc(client, workspaceUid)), delta: false };
  }
  const touched = new Set();
  for (const r of saveRows) {
    for (const k of r.keys.split(' ')) if (k) touched.add(k);
  }
  const changed = {};
  const removed = [];
  for (const key of touched) {
    if (!key.includes('/')) {
      const whole = await client.query(`SELECT value_json FROM v3_workspace_docs WHERE workspace_uid = $1 AND key = $2`, [workspaceUid, key]);
      if (whole.rows.length) {
        own(changed, key, whole.rows[0].value_json);
        continue;
      }
      const splitRows = await client.query(`SELECT key, value_json FROM v3_workspace_docs WHERE workspace_uid = $1 AND key LIKE $2`, [workspaceUid, key + '/%']);
      if (splitRows.rows.length) {
        for (const sr of splitRows.rows) own(changed, sr.key, sr.value_json);
        continue;
      }
      removed.push(key);
    } else {
      const exact = await client.query(`SELECT value_json FROM v3_workspace_docs WHERE workspace_uid = $1 AND key = $2`, [workspaceUid, key]);
      if (exact.rows.length) {
        own(changed, key, exact.rows[0].value_json);
      } else {
        const field = key.split('/')[0];
        const whole = await client.query(`SELECT value_json FROM v3_workspace_docs WHERE workspace_uid = $1 AND key = $2`, [workspaceUid, field]);
        if (whole.rows.length) own(changed, field, whole.rows[0].value_json);
        else removed.push(key);
      }
    }
  }
  return { version: current, delta: true, changed, removed };
}

/**
 * Optimistically locked, saveId-idempotent write into PostgreSQL (`v3_workspace_docs`).
 * Acquires a per-workspace advisory transaction lock (`pg_advisory_xact_lock`) so concurrent
 * writers on DIFFERENT workspaces run 100% in parallel while writers on the SAME workspace
 * serialize cleanly without SQLITE_BUSY errors or lost updates!
 */
async function writeWorkspaceDoc(client, workspaceUid, { baseVersion, set = {}, remove = [], by = 'agent', saveId } = {}) {
  if (!set || typeof set !== 'object' || Array.isArray(set) || !Array.isArray(remove)) throw problem('invalid-request', 400);
  if (saveId !== undefined && (typeof saveId !== 'string' || !SAVE_ID_RE.test(saveId))) throw problem('invalid-request', 400);
  const keys = [...Object.keys(set), ...remove];
  if (!Number.isInteger(baseVersion) || !keys.length || keys.some(k => typeof k !== 'string' || !KEY_RE.test(k)) || new Set(keys).size !== keys.length) {
    throw problem('invalid-request', 400);
  }
  const encoded = Object.entries(set).map(([k, v]) => {
    const json = JSON.stringify(sanitizeJsonValue(v));
    if (json === undefined) throw problem('invalid-request', 400);
    if (Buffer.byteLength(json, 'utf8') > MAX_VALUE) throw problem('too-long', 413);
    return [k, json];
  });

  // Per-workspace transactional serialization lock (never blocks other workspaces!)
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`wsdoc:${workspaceUid}`]);

  const current = await currentVersion(client, workspaceUid);
  if (saveId) {
    const prior = await client.query(
      `SELECT version FROM v3_workspace_save_ids WHERE workspace_uid = $1 AND save_id = $2`,
      [workspaceUid, saveId]
    );
    if (prior.rows.length && Number(prior.rows[0].version) === current) {
      return { version: current, idempotentReplay: true };
    }
  }
  if (baseVersion !== current) {
    throw problem('version-conflict', 409, { version: current });
  }

  const splitWholeIfNeeded = async field => {
    const whole = await client.query(`SELECT value_json FROM v3_workspace_docs WHERE workspace_uid = $1 AND key = $2`, [workspaceUid, field]);
    if (!whole.rows.length) return;
    const value = whole.rows[0].value_json;
    if (SPLIT_LISTS.has(field) && Array.isArray(value)) {
      const seen = new Set();
      if (value.some(it => !it || typeof it !== 'object' || typeof it.id !== 'string' || !KEY_RE.test(`${field}/${it.id}`) || seen.has(it.id) || !seen.add(it.id))) {
        throw problem('key-conflict', 409);
      }
      await client.query(`DELETE FROM v3_workspace_docs WHERE workspace_uid = $1 AND key = $2`, [workspaceUid, field]);
      for (const it of value) {
        await client.query(
          `INSERT INTO v3_workspace_docs(workspace_uid, key, value_json, updated_at) VALUES ($1, $2, $3::jsonb, NOW())
           ON CONFLICT(workspace_uid, key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
          [workspaceUid, `${field}/${it.id}`, JSON.stringify(it)]
        );
      }
      return;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(id => !KEY_RE.test(`${field}/${id}`))) {
      throw problem('key-conflict', 409);
    }
    await client.query(`DELETE FROM v3_workspace_docs WHERE workspace_uid = $1 AND key = $2`, [workspaceUid, field]);
    for (const [id, part] of Object.entries(value)) {
      await client.query(
        `INSERT INTO v3_workspace_docs(workspace_uid, key, value_json, updated_at) VALUES ($1, $2, $3::jsonb, NOW())
         ON CONFLICT(workspace_uid, key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
        [workspaceUid, `${field}/${id}`, JSON.stringify(part)]
      );
    }
  };

  for (const [key, json] of encoded) {
    const slash = key.indexOf('/');
    const field = slash >= 0 ? key.slice(0, slash) : key;
    if (slash < 0) {
      await client.query(`DELETE FROM v3_workspace_docs WHERE workspace_uid = $1 AND key LIKE $2`, [workspaceUid, `${field}/%`]);
    } else {
      await splitWholeIfNeeded(field);
    }
    await client.query(
      `INSERT INTO v3_workspace_docs(workspace_uid, key, value_json, updated_at) VALUES ($1, $2, $3::jsonb, NOW())
       ON CONFLICT(workspace_uid, key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
      [workspaceUid, key, json]
    );
  }
  for (const key of remove) {
    const slash = key.indexOf('/');
    const field = slash >= 0 ? key.slice(0, slash) : key;
    if (slash >= 0) await splitWholeIfNeeded(field);
    await client.query(`DELETE FROM v3_workspace_docs WHERE workspace_uid = $1 AND key = $2`, [workspaceUid, key]);
    if (slash < 0) {
      await client.query(`DELETE FROM v3_workspace_docs WHERE workspace_uid = $1 AND key LIKE $2`, [workspaceUid, `${key}/%`]);
    }
  }

  const next = current + 1;
  await client.query(
    `INSERT INTO v3_workspace_saves(workspace_uid, version, at, by, keys) VALUES ($1, $2, NOW(), $3, $4)`,
    [workspaceUid, next, String(by), keys.join(' ')]
  );
  if (saveId) {
    await client.query(
      `INSERT INTO v3_workspace_save_ids(workspace_uid, save_id, version) VALUES ($1, $2, $3)
       ON CONFLICT(workspace_uid, save_id) DO UPDATE SET version = EXCLUDED.version`,
      [workspaceUid, saveId, next]
    );
  }
  return { version: next, idempotentReplay: false };
}

/**
 * Purges a field completely from `v3_workspace_docs` and erases its key trace from `v3_workspace_saves`
 * (matches `site-data.cjs` `purge()` semantics 100%).
 */
async function purgeWorkspaceField(client, workspaceUid, { baseVersion, field, by = 'agent' } = {}) {
  if (typeof field !== 'string' || !KEY_RE.test(field) || field.includes('/')) {
    throw problem('invalid-request', 400);
  }
  if (!Number.isInteger(baseVersion)) throw problem('invalid-request', 400);

  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`wsdoc:${workspaceUid}`]);
  const current = await currentVersion(client, workspaceUid);
  if (baseVersion !== current) {
    throw problem('version-conflict', 409, { version: current });
  }
  await client.query(
    `DELETE FROM v3_workspace_docs WHERE workspace_uid = $1 AND (key = $2 OR key LIKE $3)`,
    [workspaceUid, field, `${field}/%`]
  );
  // Scrub field name from historical saves key log
  const saves = (await client.query(
    `SELECT version, keys FROM v3_workspace_saves WHERE workspace_uid = $1`,
    [workspaceUid]
  )).rows;
  for (const row of saves) {
    const parts = String(row.keys || '').split(' ').filter(k => k && k !== field && !k.startsWith(field + '/'));
    const nextKeys = parts.join(' ');
    if (nextKeys !== row.keys) {
      await client.query(
        `UPDATE v3_workspace_saves SET keys = $3 WHERE workspace_uid = $1 AND version = $2`,
        [workspaceUid, row.version, nextKeys]
      );
    }
  }
  const next = current + 1;
  await client.query(
    `INSERT INTO v3_workspace_saves(workspace_uid, version, at, by, keys) VALUES ($1, $2, NOW(), $3, '')`,
    [workspaceUid, next, String(by)]
  );
  return { version: next };
}

module.exports = { readWorkspaceDoc, readWorkspaceDocSince, writeWorkspaceDoc, purgeWorkspaceField, KEY_RE, SAVE_ID_RE };
