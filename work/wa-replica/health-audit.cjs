// Fast read-only post-deploy health audit across every sub-site database in a data directory.
// Checks structural invariants that prevent silent sync stalls (e.g. waCursor > MAX(seq) or epoch-ms cursor corruption).
// Never prints customer PII, phone numbers, or message text.
// Usage: node work/wa-replica/health-audit.cjs [dataDir]
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const openwaSlots = require('./openwa-slots.cjs');

const STUCK_SENDING_MS = 5 * 60 * 1000;
const EPOCH_CURSOR_FLOOR = 1e12;
const CRM_CATCHUP_STALE_MS = 35 * 60 * 1000;
const CRM_BACKUP_STALE_MS = 36 * 60 * 60 * 1000;

function discoverSites(dataDir) {
  const names = new Set();
  if (!fs.existsSync(dataDir)) return [];
  for (const entry of fs.readdirSync(dataDir)) {
    const mSite = entry.match(/^site-([a-z0-9][a-z0-9-]{0,39})\.db$/);
    if (mSite && mSite[1] !== 'master') names.add(mSite[1]);
    const mWa = entry.match(/^wa-([a-z0-9][a-z0-9-]{0,39})\.db$/);
    if (mWa && mWa[1] !== 'master') names.add(mWa[1]);
  }
  return [...names].sort();
}

function countDuplicateAccountPhones(accounts) {
  if (!Array.isArray(accounts) || accounts.length < 2) return 0;
  const counts = new Map();
  for (const a of accounts) {
    if (!a || typeof a !== 'object') continue;
    const d = String(a.number || a.phone || '').replace(/\D+/g, '');
    if (d.length < 7) continue;
    counts.set(d, (counts.get(d) || 0) + 1);
  }
  let dups = 0;
  for (const n of counts.values()) if (n > 1) dups += 1;
  return dups;
}

function auditSite(dataDir, siteId, now) {
  const siteFile = path.join(dataDir, `site-${siteId}.db`);
  const waFile = path.join(dataDir, `wa-${siteId}.db`);
  const report = {
    site: siteId,
    version: null,
    waCursor: null,
    waMaxSeq: null,
    waAccounts: 0,
    waSlots: 0,
    stuckSending: 0,
    duplicateAccountPhones: 0,
    errors: [],
    warnings: [],
  };

  if (fs.existsSync(siteFile)) {
    let sdb;
    try {
      sdb = new DatabaseSync(siteFile, { readOnly: true });
      sdb.exec('PRAGMA busy_timeout = 2000');
      const tables = new Set(sdb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
      if (tables.has('saves')) {
        const row = sdb.prepare('SELECT MAX(version) AS v FROM saves').get();
        report.version = row?.v ?? null;
      }
      if (tables.has('doc')) {
        const curRow = sdb.prepare('SELECT json FROM doc WHERE key = ?').get('waCursor');
        if (curRow && curRow.json !== undefined) {
          const parsed = JSON.parse(curRow.json);
          report.waCursor = Number(parsed);
          if (!Number.isFinite(report.waCursor) || report.waCursor < 0) {
            report.errors.push(`invalid waCursor=${String(curRow.json)}`);
          } else if (report.waCursor >= EPOCH_CURSOR_FLOOR) {
            report.errors.push(`epoch-ms waCursor=${report.waCursor}`);
          }
        }
        const accDocRow = sdb.prepare('SELECT json FROM doc WHERE key = ?').get('accounts');
        if (accDocRow && accDocRow.json) {
          try {
            const parsedAcc = JSON.parse(accDocRow.json);
            const dupPhones = countDuplicateAccountPhones(parsedAcc);
            if (dupPhones > 0) {
              report.duplicateAccountPhones = dupPhones;
              report.warnings.push(`duplicate-account-phone(x${dupPhones})`);
            }
          } catch {}
        }
        const msgRows = sdb.prepare("SELECT json FROM doc WHERE key LIKE 'messages/%'").all();
        for (const r of msgRows) {
          let list;
          try { list = JSON.parse(r.json); } catch { continue; }
          if (!Array.isArray(list)) continue;
          for (const m of list) {
            if (m && m.side === 'out' && m.status === 'sending' && Number(m.at) > 0 && now - Number(m.at) > STUCK_SENDING_MS) {
              report.stuckSending += 1;
            }
          }
        }
        if (report.stuckSending > 0) {
          report.warnings.push(`stuck sending messages=${report.stuckSending}`);
        }
      }
    } catch (error) {
      report.errors.push(`site-db-error: ${error.code || error.message}`);
    } finally {
      try { sdb?.close(); } catch {}
    }
  }

  if (fs.existsSync(waFile)) {
    let wdb;
    try {
      wdb = new DatabaseSync(waFile, { readOnly: true });
      wdb.exec('PRAGMA busy_timeout = 2000');
      const tables = new Set(wdb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
      if (tables.has('event')) {
        const row = wdb.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM event').get();
        report.waMaxSeq = Number(row?.m ?? 0);
      }
      if (tables.has('account')) {
        const cols = wdb.prepare('PRAGMA table_info(account)').all().map(c => c.name);
        const hasSlot = cols.includes('slot');
        const accRows = wdb.prepare(hasSlot ? 'SELECT id, slot FROM account' : 'SELECT id FROM account').all();
        report.waAccounts = accRows.length;
        const envSlots = new Set(openwaSlots.discoverSlotEnvFiles(dataDir, siteId));
        const allSlots = new Set(envSlots);
        for (const r of accRows) {
          const s = openwaSlots.normalizeSlot(r.slot) || openwaSlots.PRIMARY_SLOT;
          allSlots.add(s);
          if (!openwaSlots.isPrimarySlot(s) && !envSlots.has(s)) {
            report.warnings.push(`missing-slot-env(${s})`);
          }
        }
        report.waSlots = allSlots.size;
      }
    } catch (error) {
      report.errors.push(`wa-db-error: ${error.code || error.message}`);
    } finally {
      try { wdb?.close(); } catch {}
    }
  }

  if (report.waCursor !== null && Number.isFinite(report.waCursor) && report.waMaxSeq !== null) {
    if (report.waCursor > report.waMaxSeq) {
      report.errors.push(`waCursor(${report.waCursor}) > waMaxSeq(${report.waMaxSeq})`);
    }
  }
  return report;
}

function auditCrmDb(dataDir, now = Date.now()) {
  const crmFile = path.join(dataDir, 'crm.db');
  if (!fs.existsSync(crmFile)) return null;
  const report = {
    cursor: null,
    orders: 0,
    withEvents: 0,
    activeAb: 0,
    convAb: 0,
    emailThreads: 0,
    emailMessages: 0,
    emailSuppressed: 0,
    emailChannelsEnabled: 0,
    badShipmentsJson: 0,
    catchUp: null,
    backupCount: 0,
    newestBackupAgeHrs: null,
    errors: [],
    warnings: [],
  };
  let db;
  try {
    db = new DatabaseSync(crmFile, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000');
    const qc = db.prepare('PRAGMA quick_check(1)').get();
    const qcVal = qc ? Object.values(qc)[0] : null;
    if (qcVal !== 'ok') {
      report.errors.push(`integrity=${String(qcVal)}`);
    }
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
    if (tables.has('crm_sync_state')) {
      const curRow = db.prepare("SELECT value FROM crm_sync_state WHERE key = 'last_oms_cursor'").get();
      if (curRow && curRow.value !== undefined && curRow.value !== null && curRow.value !== '') {
        const cur = Number(curRow.value);
        report.cursor = cur;
        if (!Number.isFinite(cur) || cur < 0) {
          report.errors.push(`invalid last_oms_cursor=${String(curRow.value)}`);
        } else if (cur >= EPOCH_CURSOR_FLOOR) {
          report.errors.push(`epoch-ms last_oms_cursor=${cur}`);
        }
      }
      const cuRow = db.prepare("SELECT value FROM crm_sync_state WHERE key = 'last_oms_catchup'").get();
      if (cuRow && cuRow.value) {
        try {
          const cu = JSON.parse(cuRow.value);
          const atMs = Date.parse(cu.at || '');
          const ageMin = Number.isFinite(atMs) ? Math.max(0, Math.round((now - atMs) / 60000)) : null;
          const fails = Number(cu.consecutiveFailures || 0);
          report.catchUp = { ok: Boolean(cu.ok), ageMin, pulled: Number(cu.pulled || 0), consecutiveFailures: fails };
          if (!cu.ok) {
            const msg = `oms-catchup-failed(x${Math.max(1, fails)}): ${String(cu.error || 'unknown').slice(0, 120)}`;
            if (fails >= 3) report.errors.push(msg);
            else report.warnings.push(msg);
          } else if (Number.isFinite(atMs) && now - atMs > CRM_CATCHUP_STALE_MS) {
            report.warnings.push(`oms-catchup-stale(${ageMin}m)`);
          }
        } catch {
          report.warnings.push('invalid last_oms_catchup json');
        }
      }
    }
    if (tables.has('scrm_orders_mirror')) {
      const rows = db.prepare('SELECT record_kind, converted_order_id, shipments_json FROM scrm_orders_mirror').all();
      for (const r of rows) {
        if (r.record_kind === 'abandoned') {
          if (r.converted_order_id) report.convAb += 1;
          else report.activeAb += 1;
          continue;
        }
        report.orders += 1;
        if (r.shipments_json) {
          try {
            const arr = JSON.parse(r.shipments_json);
            if (!Array.isArray(arr)) {
              report.badShipmentsJson += 1;
            } else if (arr.some(s => s && Array.isArray(s.events) && s.events.length > 0)) {
              report.withEvents += 1;
            }
          } catch {
            report.badShipmentsJson += 1;
          }
        }
      }
      if (report.badShipmentsJson > 0) {
        report.errors.push(`malformed shipments_json rows=${report.badShipmentsJson}`);
      }
    }
    if (tables.has('crm_email_threads')) {
      report.emailThreads = Number(db.prepare('SELECT COUNT(*) AS c FROM crm_email_threads').get()?.c || 0);
    }
    if (tables.has('crm_email_messages')) {
      report.emailMessages = Number(db.prepare('SELECT COUNT(*) AS c FROM crm_email_messages').get()?.c || 0);
    }
    if (tables.has('crm_email_suppressions')) {
      report.emailSuppressed = Number(db.prepare('SELECT COUNT(*) AS c FROM crm_email_suppressions').get()?.c || 0);
    }
  } catch (error) {
    report.errors.push(`crm-db-error: ${error.code || error.message}`);
  } finally {
    try { db?.close(); } catch {}
  }

  const emailCfgPath = path.join(dataDir, 'crm-email-channels.json');
  if (fs.existsSync(emailCfgPath)) {
    try {
      const st = fs.statSync(emailCfgPath);
      if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
        report.warnings.push(`crm-email-channels.json loose mode=${(st.mode & 0o777).toString(8)}`);
      }
      const parsed = JSON.parse(fs.readFileSync(emailCfgPath, 'utf8'));
      const chs = Object.values(parsed?.channels || {});
      report.emailChannelsEnabled = chs.filter(x => x && x.enabled && x.accountId && x.apiToken).length;
    } catch {
      report.errors.push('invalid crm-email-channels.json');
    }
  }
  const backupDir = path.join(dataDir, 'backups');
  if (fs.existsSync(backupDir)) {
    let newestMs = 0;
    for (const f of fs.readdirSync(backupDir)) {
      if (!f.startsWith('crm-backup-') || !f.endsWith('.db')) continue;
      report.backupCount += 1;
      try {
        const mt = fs.statSync(path.join(backupDir, f)).mtimeMs;
        if (mt > newestMs) newestMs = mt;
      } catch {}
    }
    if (newestMs > 0) {
      const ageHrs = Math.max(0, Math.round((now - newestMs) / 3600000));
      report.newestBackupAgeHrs = ageHrs;
      if (now - newestMs > CRM_BACKUP_STALE_MS) {
        report.warnings.push(`crm-backup-stale(${ageHrs}h)`);
      }
    }
  }
  return report;
}

function auditDataDir(dataDir, { now = Date.now() } = {}) {
  const started = Date.now();
  const siteIds = discoverSites(dataDir);
  const sites = siteIds.map(id => auditSite(dataDir, id, now));
  const crm = auditCrmDb(dataDir, now);
  const errors = [];
  const warnings = [];
  for (const s of sites) {
    for (const e of s.errors) errors.push(`${s.site}: ${e}`);
    for (const w of s.warnings) warnings.push(`${s.site}: ${w}`);
  }
  if (crm) {
    for (const e of crm.errors) errors.push(`crm: ${e}`);
    for (const w of crm.warnings) warnings.push(`crm: ${w}`);
  }
  return {
    ok: errors.length === 0,
    durationMs: Date.now() - started,
    sites,
    crm,
    errors,
    warnings,
  };
}

async function auditPgShadow(env = process.env, { dataDir = null, siteReports = null, now = Date.now() } = {}) {
  const connUrl = env.WA_SCRM_PG_ADMIN_URL || env.WA_SCRM_V3_PG_ADMIN_URL || env.WA_SCRM_PG_URL || env.WA_SCRM_V3_PG_APP_URL || '';
  if (!connUrl) return null;
  const liveDocs = env.WA_SCRM_PG_LIVE_DOCS === '1';
  const report = {
    configured: true,
    liveDocs,
    ok: false,
    version: '',
    workspaces: 0,
    tokenVault: 0,
    persons: 0,
    scopedCustomers: 0,
    orders: 0,
    workspaceDocs: 0,
    rlsForcedTables: 0,
    lastSyncAt: null,
    driftCount: null,
    errors: [],
    warnings: [],
  };
  let Client;
  try {
    ({ Client } = require('./v3-pg/node_modules/pg'));
  } catch {
    try { ({ Client } = require('pg')); } catch (err) {
      report.warnings.push(`pg-module-missing: ${err?.code || err?.message}`);
      report.ok = true;
      return report;
    }
  }
  const client = new Client({ connectionString: connUrl, connectionTimeoutMillis: 3000 });
  try {
    await client.connect();
    report.version = String((await client.query(`SELECT current_setting('server_version') AS v`)).rows[0]?.v || '');
    const rlsRes = await client.query(`SELECT COUNT(*)::int AS c FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname LIKE 'v3_%' AND relrowsecurity = true AND relforcerowsecurity = true`);
    report.rlsForcedTables = Number(rlsRes.rows[0]?.c || 0);
    if (report.rlsForcedTables < 20) {
      report.warnings.push(`rls-forced-tables-low(${report.rlsForcedTables})`);
    }
    const cnt = async tbl => Number((await client.query(`SELECT COUNT(*)::int AS c FROM ${tbl}`)).rows[0]?.c || 0);
    report.workspaces = await cnt('v3_workspaces');
    report.tokenVault = await cnt('v3_workspace_token_vault');
    report.persons = await cnt('v3_persons');
    report.scopedCustomers = await cnt('v3_scoped_customers');
    report.orders = await cnt('v3_orders');
    report.workspaceDocs = await cnt('v3_workspace_docs');
    if (report.workspaces > 0 && report.tokenVault < report.workspaces) {
      report.errors.push(`token-vault-short(${report.tokenVault}<${report.workspaces})`);
    }
    // Wave M2B/M3/M4A: when PG holds live workspace docs & WA stores (site-*.db & wa-*.db archived),
    // discover all non-master sub-sites directly from PG and audit version, waMaxSeq, waAccounts, waSlots, waCursor <= waMaxSeq & stuckSending!
    if (Array.isArray(siteReports) && (liveDocs || siteReports.some(s => s.version === null || s.waMaxSeq === null))) {
      const wsRows = (await client.query(`SELECT slug, workspace_uid FROM v3_workspaces WHERE slug <> 'master' ORDER BY slug ASC`)).rows;
      const wsMap = new Map(wsRows.map(r => [r.slug, r.workspace_uid]));
      const bySite = new Map(siteReports.map(s => [s.site, s]));
      if (liveDocs) {
        for (const r of wsRows) {
          if (!bySite.has(r.slug)) {
            const added = {
              site: r.slug,
              version: null,
              waCursor: null,
              waMaxSeq: null,
              waAccounts: 0,
              waSlots: 0,
              stuckSending: 0,
              duplicateAccountPhones: 0,
              errors: [],
              warnings: [],
            };
            siteReports.push(added);
            bySite.set(r.slug, added);
          }
        }
        siteReports.sort((a, b) => a.site.localeCompare(b.site));
      }
      for (const s of siteReports) {
        const wsUid = wsMap.get(s.site);
        if (!wsUid) continue;
        if (liveDocs || s.waMaxSeq === null) {
          const seqRow = await client.query(`SELECT COALESCE(MAX(seq), 0)::bigint AS m FROM v3_wa_events WHERE workspace_uid = $1`, [wsUid]);
          s.waMaxSeq = Number(seqRow.rows[0]?.m ?? 0);
          const accRows = (await client.query(`SELECT account_id AS id, slot FROM v3_wa_accounts WHERE workspace_uid = $1`, [wsUid])).rows;
          s.waAccounts = accRows.length;
          const envSlots = new Set(dataDir ? openwaSlots.discoverSlotEnvFiles(dataDir, s.site) : []);
          const allSlots = new Set(envSlots);
          for (const r of accRows) {
            const sl = openwaSlots.normalizeSlot(r.slot) || openwaSlots.PRIMARY_SLOT;
            allSlots.add(sl);
            if (!openwaSlots.isPrimarySlot(sl) && dataDir && !envSlots.has(sl)) {
              s.warnings.push(`missing-slot-env(${sl})`);
            }
          }
          s.waSlots = allSlots.size;
        }
        if (s.version !== null && !liveDocs) continue;
        const verRow = await client.query(`SELECT COALESCE(MAX(version), 0)::bigint AS v FROM v3_workspace_saves WHERE workspace_uid = $1`, [wsUid]);
        s.version = Number(verRow.rows[0]?.v ?? 0);
        const curRow = await client.query(`SELECT value_json FROM v3_workspace_docs WHERE workspace_uid = $1 AND key = 'waCursor'`, [wsUid]);
        if (curRow.rows.length) {
          const parsed = Number(curRow.rows[0].value_json);
          s.waCursor = parsed;
          if (!Number.isFinite(parsed) || parsed < 0) s.errors.push(`pg invalid waCursor=${String(curRow.rows[0].value_json)}`);
          else if (parsed >= EPOCH_CURSOR_FLOOR) s.errors.push(`pg epoch-ms waCursor=${parsed}`);
          else if (s.waMaxSeq !== null && parsed > s.waMaxSeq) s.errors.push(`pg waCursor(${parsed}) > waMaxSeq(${s.waMaxSeq})`);
        }
        const accDocRows = (await client.query(`SELECT value_json FROM v3_workspace_docs WHERE workspace_uid = $1 AND (key = 'accounts' OR key LIKE 'accounts/%')`, [wsUid])).rows;
        const pgDocAccounts = [];
        for (const ar of accDocRows) {
          const v = ar.value_json;
          if (Array.isArray(v)) pgDocAccounts.push(...v);
          else if (v && typeof v === 'object') pgDocAccounts.push(v);
        }
        const dupPhones = countDuplicateAccountPhones(pgDocAccounts);
        if (dupPhones > 0) {
          s.duplicateAccountPhones = dupPhones;
          s.warnings.push(`duplicate-account-phone(x${dupPhones})`);
        }
        const msgRows = (await client.query(`SELECT value_json FROM v3_workspace_docs WHERE workspace_uid = $1 AND (key = 'messages' OR key LIKE 'messages/%')`, [wsUid])).rows;
        let stuck = 0;
        for (const mr of msgRows) {
          const v = mr.value_json;
          const lists = Array.isArray(v) ? [v] : (v && typeof v === 'object' ? Object.values(v) : []);
          for (const list of lists) {
            if (!Array.isArray(list)) continue;
            for (const m of list) {
              if (m && m.side === 'out' && m.status === 'sending' && Number(m.at) > 0 && now - Number(m.at) > STUCK_SENDING_MS) stuck += 1;
            }
          }
        }
        s.stuckSending = stuck;
        if (stuck > 0) s.warnings.push(`pg stuck sending messages=${stuck}`);
      }
    }
    const syncRow = await client.query(`SELECT value FROM v3_sync_state WHERE key = 'v3_shadow_sync_last'`);
    if (syncRow.rows.length > 0) {
      try {
        const parsed = JSON.parse(syncRow.rows[0].value);
        report.lastSyncAt = parsed.at || null;
        report.driftCount = Number(parsed?.parity?.driftCount ?? 0);
        if (report.driftCount > 0) {
          report.warnings.push(`shadow-parity-drift(${report.driftCount})`);
        }
      } catch {
        report.warnings.push('invalid-shadow-sync-state');
      }
    }
    report.ok = report.errors.length === 0;
  } catch (error) {
    report.errors.push(`pg-error: ${error.code || error.message}`);
    report.ok = false;
  } finally {
    try { await client.end(); } catch {}
  }
  return report;
}

if (require.main === module) {
  (async () => {
    const dataDir = process.argv[2] || process.env.WA_SCRM_DATA_DIR || '/data';
    const result = auditDataDir(dataDir);
    const pg = await auditPgShadow(process.env, { dataDir, siteReports: result.sites });
    // Re-collect errors/warnings in case PG live docs populated per-site waCursor/stuckSending checks
    result.errors = [];
    result.warnings = [];
    for (const s of result.sites) {
      for (const e of s.errors) result.errors.push(`${s.site}: ${e}`);
      for (const w of s.warnings) result.warnings.push(`${s.site}: ${w}`);
      const tag = s.errors.length ? 'FAIL' : s.warnings.length ? 'WARN' : 'OK  ';
      const extra = [...s.errors, ...s.warnings].join('; ');
      console.log(`[${tag}] site=${s.site} ver=${s.version ?? '-'} cursor=${s.waCursor ?? '-'} maxSeq=${s.waMaxSeq ?? '-'} accounts=${s.waAccounts} slots=${s.waSlots}${extra ? ' | ' + extra : ''}`);
    }
    if (result.crm) {
      const c = result.crm;
      for (const e of c.errors) result.errors.push(`crm: ${e}`);
      for (const w of c.warnings) result.warnings.push(`crm: ${w}`);
      const tag = c.errors.length ? 'FAIL' : c.warnings.length ? 'WARN' : 'OK  ';
      const cuTxt = c.catchUp ? `${c.catchUp.ok ? 'ok' : 'err'}(${c.catchUp.ageMin ?? '-'}m)` : '-';
      const extra = [...c.errors, ...c.warnings].join('; ');
      console.log(`[${tag}] crm cursor=${c.cursor ?? '-'} orders=${c.orders} withEvents=${c.withEvents} activeAb=${c.activeAb} convAb=${c.convAb} emails=${c.emailThreads}/${c.emailMessages}(ch=${c.emailChannelsEnabled},unsub=${c.emailSuppressed}) catchup=${cuTxt} backups=${c.backupCount}${extra ? ' | ' + extra : ''}`);
    }
    if (pg) {
      for (const e of pg.errors) result.errors.push(`pg: ${e}`);
      for (const w of pg.warnings) result.warnings.push(`pg: ${w}`);
      const tag = pg.errors.length ? 'FAIL' : pg.warnings.length ? 'WARN' : 'OK  ';
      const extra = [...pg.errors, ...pg.warnings].join('; ');
      console.log(`[${tag}] pg v=${pg.version || '-'} mode=${pg.liveDocs ? 'live' : 'shadow'} rls=${pg.rlsForcedTables} ws=${pg.workspaces} tokens=${pg.tokenVault} docs=${pg.workspaceDocs} persons=${pg.persons} scoped=${pg.scopedCustomers} orders=${pg.orders} drift=${pg.driftCount ?? '-'}${extra ? ' | ' + extra : ''}`);
    }
    result.ok = result.errors.length === 0;
    console.log(`health-audit ${result.ok ? 'PASS' : 'FAIL'} sites=${result.sites.length} errors=${result.errors.length} warnings=${result.warnings.length} ms=${result.durationMs}`);
    process.exit(result.ok ? 0 : 1);
  })();
}

module.exports = { auditDataDir, auditSite, auditCrmDb, auditPgShadow, discoverSites };
