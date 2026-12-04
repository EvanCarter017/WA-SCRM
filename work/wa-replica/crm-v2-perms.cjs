// WA-SCRM V2 Flat Dot-Namespace Hierarchical Permission Engine (LuckPerms / Shiro style).
// Flat storage in SQLite `permission_nodes(subject, node, effect)`, hierarchical dot-separated evaluation:
//   - Nodes: lowercase dot-segments e.g. `wa.slot.mango.*`, `wa.slot.lijun.cold`, `crm.customer.own.*`, `erp.order.view`
//   - Negation shorthand in config/UI: `-wa.slot.lijun.cold` => { node: 'wa.slot.lijun.cold', effect: 'deny' }
//   - Deterministic precedence (zero state confusion):
//       1) Immutable System Security Floor (`tech` zero-PII on crm/erp/mail/wa-send; `admin` anti-lockout on admin.permissions.*)
//       2) Subject Scope: `user:<username>` overrides `role:<role>`
//       3) Specificity within same scope: exact literal segments beat narrower wildcard beats broader wildcard (`*`)
//       4) Tie-breaker at equal scope & specificity: `deny` beats `allow`
//       5) Default: fail-closed `deny`
'use strict';

const { problem, cleanStr } = require('./crm-v2-store.cjs');

const SUBJECT_RE = /^(?:role:(?:admin|supervisor|agent|tech)|user:[a-z0-9][a-z0-9._-]{0,63})$/;
const SEGMENT_RE = /^(?:\*|[a-z0-9][a-z0-9_-]{0,47})$/;
const MAX_NODE_LEN = 160;
const MAX_SEGMENTS = 8;

// Built-in canonical namespace catalog (drives visual tree editor & docs; custom future namespaces e.g. erp.store.* are also allowed)
const NODE_CATALOG = [
  {
    namespace: 'wa.slot',
    label: 'WhatsApp 容器通道节点（驱动 OpenWA 容器路由与陌生新客归属）',
    dynamic: 'slot',
    actions: [
      { suffix: '*', label: '全部通道权限', desc: '包含查看、接新客、发送、首触与管理' },
      { suffix: 'view', label: '可见/同步', desc: '在工作台可见该 OpenWA 号码与在线状态' },
      { suffix: 'inbound', label: '陌生新客进线', desc: '唯一持有者自动归属直达会话；多人共持或无人持有进公海池' },
      { suffix: 'send', label: '允许发消息', desc: '允许经由该 OpenWA 容器发送消息与文件' },
      { suffix: 'cold', label: '允许冷启动首触', desc: '允许向陌生新客首触（同时受槽位物理养号配额限制）' },
      { suffix: 'manage', label: '通道运维管理', desc: '扫码绑定、养号配置、配额调整与人工报废' },
    ],
  },
  {
    namespace: 'crm.customer',
    label: '客户资产与公海池节点',
    nodes: [
      { node: 'crm.customer.own.*', label: '本人归属客户（全部操作）' },
      { node: 'crm.customer.own.view', label: '本人客户 · 查看' },
      { node: 'crm.customer.own.message', label: '本人客户 · 发消息' },
      { node: 'crm.customer.own.edit', label: '本人客户 · 编辑资料/标签' },
      { node: 'crm.customer.own.followup', label: '本人客户 · 跟进与转交' },
      { node: 'crm.customer.collab.*', label: '协作客户（受单客协作者位约束）' },
      { node: 'crm.customer.pool.view', label: '公海与抢救池 · 查看' },
      { node: 'crm.customer.pool.claim', label: '公海与抢救池 · 认领客户' },
      { node: 'crm.customer.all.view', label: '全员客户 · 只读巡检（主管/管理员）' },
      { node: 'crm.customer.all.assign', label: '全员客户 · 分配与转交' },
      { node: 'crm.customer.all.edit', label: '全员客户 · 编辑全局资料' },
      { node: 'crm.customer.all.followup', label: '全员客户 · 查看与安排跟进' },
      { node: 'crm.customer.all.message', label: '全员客户 · 代发消息（默认拒绝）' },
    ],
  },
  {
    namespace: 'erp',
    label: 'ERP 与独立站中控节点（外部服务统一命名空间）',
    nodes: [
      { node: 'erp.order.view', label: '全局订单中心 · 查看' },
      { node: 'erp.order.sync', label: '订单与 17TRACK 同步触发' },
      { node: 'erp.store.*', label: '全部独立站 12 项指纹查看' },
    ],
  },
  {
    namespace: 'mail',
    label: '邮件中控通道节点（外部邮件服务统一命名空间）',
    nodes: [
      { node: 'mail.inbox.own.*', label: '本人归属客户邮件 · 读写' },
      { node: 'mail.inbox.all.view', label: '全员邮件 · 只读巡检' },
      { node: 'mail.send', label: '邮件外发通道权限' },
    ],
  },
  {
    namespace: 'ops',
    label: '系统运维与技术中控节点（零 PII）',
    nodes: [
      { node: 'ops.*', label: '全部技术运维权限' },
      { node: 'ops.openwa.*', label: 'OpenWA 容器监控与养号策略' },
      { node: 'ops.ai.*', label: 'AI 模型提供方与全局提示词配置' },
    ],
  },
  {
    namespace: 'admin',
    label: '平台超级管理节点',
    nodes: [
      { node: '*', label: '全局通配超级权限' },
      { node: 'admin.permissions.*', label: '扁平权限节点管理与配置导入导出' },
    ],
  },
];

const DEFAULT_ROLE_RULES = {
  'role:admin': [
    { node: '*', effect: 'allow', note: '管理员默认全局通配' },
    { node: 'crm.customer.all.message', effect: 'deny', note: '管理员巡检不代发客服聊天消息' },
  ],
  'role:supervisor': [
    { node: 'crm.customer.all.view', effect: 'allow', note: '主管全员客户只读巡检' },
    { node: 'crm.customer.all.assign', effect: 'allow', note: '主管分配与转交客户' },
    { node: 'crm.customer.all.edit', effect: 'allow', note: '主管编辑客户全局属性' },
    { node: 'crm.customer.all.followup', effect: 'allow', note: '主管跟进管理' },
    { node: 'crm.customer.all.message', effect: 'deny', note: '主管不代发聊天消息' },
    { node: 'crm.customer.pool.*', effect: 'allow', note: '主管查看与分配公海抢救池' },
    { node: 'wa.slot.*.view', effect: 'allow', note: '主管查看全池号码状态' },
    { node: 'erp.order.view', effect: 'allow', note: '主管查看全局订单中心' },
    { node: 'mail.inbox.all.view', effect: 'allow', note: '主管只读巡检邮件' },
  ],
  'role:agent': [
    { node: 'crm.customer.own.*', effect: 'allow', note: '客服操作本人归属客户' },
    { node: 'crm.customer.collab.*', effect: 'allow', note: '客服操作已授权的协作客户' },
    { node: 'crm.customer.pool.view', effect: 'allow', note: '客服查看公海与抢救池' },
    { node: 'crm.customer.pool.claim', effect: 'allow', note: '客服认领公海客户' },
    { node: 'erp.order.view', effect: 'allow', note: '客服查看可见客户的订单' },
    { node: 'mail.inbox.own.*', effect: 'allow', note: '客服收发本人客户的邮件' },
    { node: 'mail.send', effect: 'allow', note: '客服邮件发送能力' },
  ],
  'role:tech': [
    { node: 'ops.*', effect: 'allow', note: 'Tech 运维中心全权' },
    { node: 'wa.slot.*.view', effect: 'allow', note: '查看号池技术健康态（零 PII）' },
    { node: 'wa.slot.*.manage', effect: 'allow', note: '管理号池养号限流与报废' },
    { node: 'crm.*', effect: 'deny', note: 'Tech 严格零 PII 隔离' },
    { node: 'erp.*', effect: 'deny', note: 'Tech 严格零 PII 隔离' },
    { node: 'mail.*', effect: 'deny', note: 'Tech 严格零 PII 隔离' },
  ],
};

function normalizeSubject(raw) {
  const s = cleanStr(raw, 80).toLowerCase();
  if (!SUBJECT_RE.test(s)) throw problem('invalid-permission-subject');
  return s;
}

function normalizeNode(raw) {
  const n = cleanStr(raw, MAX_NODE_LEN).toLowerCase();
  if (!n || n.length > MAX_NODE_LEN) throw problem('invalid-permission-node');
  const segs = n.split('.');
  if (segs.length > MAX_SEGMENTS) throw problem('invalid-permission-node');
  for (const seg of segs) {
    if (!SEGMENT_RE.test(seg)) throw problem('invalid-permission-node');
  }
  return n;
}

// Parse compact config notation: `-wa.slot.lijun.cold` => deny, `wa.slot.mango.*` or `+wa.slot.mango.*` => allow
function parseRuleEntry(entry) {
  if (typeof entry === 'string') {
    const trimmed = entry.trim();
    if (!trimmed || trimmed.startsWith('#')) return null;
    if (trimmed.startsWith('-')) return { node: normalizeNode(trimmed.slice(1)), effect: 'deny', note: '' };
    if (trimmed.startsWith('+')) return { node: normalizeNode(trimmed.slice(1)), effect: 'allow', note: '' };
    return { node: normalizeNode(trimmed), effect: 'allow', note: '' };
  }
  if (entry && typeof entry === 'object') {
    const rawNode = String(entry.node || '').trim();
    let effect = entry.effect === 'deny' ? 'deny' : (entry.effect === 'allow' ? 'allow' : '');
    let cleanNode = rawNode;
    if (rawNode.startsWith('-')) {
      cleanNode = rawNode.slice(1);
      effect = effect || 'deny';
    } else if (rawNode.startsWith('+')) {
      cleanNode = rawNode.slice(1);
      effect = effect || 'allow';
    }
    effect = effect || 'allow';
    return { node: normalizeNode(cleanNode), effect, note: cleanStr(entry.note || '', 160) };
  }
  throw problem('invalid-permission-node');
}

function formatCompactRule(rule) {
  return (rule.effect === 'deny' ? '-' : '') + rule.node;
}

// Match pattern `patternNode` against concrete target `targetNode`.
// Returns specificity score >= 0 when matched, or -1 when not matched.
// Exact-depth match (`wa.slot.mango.cold` = 1440, `wa.slot.*.cold` = 1340) always beats prefix wildcard (`wa.slot.mango.*` = 330 > `wa.slot.*` = 220 > `*` = 0).
function matchSpecificity(patternNode, targetNode) {
  const p = patternNode.split('.');
  const t = targetNode.split('.');
  const isPrefixWildcard = p[p.length - 1] === '*';

  if (isPrefixWildcard) {
    const prefixLen = p.length - 1;
    if (t.length < prefixLen) return -1;
    let exactLiterals = 0;
    for (let i = 0; i < prefixLen; i++) {
      if (p[i] === '*') continue;
      if (p[i] !== t[i]) return -1;
      exactLiterals += 1;
    }
    return exactLiterals * 100 + prefixLen * 10;
  }

  if (p.length !== t.length) return -1;
  let exactLiterals = 0;
  for (let i = 0; i < p.length; i++) {
    if (p[i] === '*') continue;
    if (p[i] !== t[i]) return -1;
    exactLiterals += 1;
  }
  return 1000 + exactLiterals * 100 + p.length * 10;
}

// Immutable Layer-3 system guardrails that cannot be broken by accidental config edits.
function checkSystemFloor(user, targetNode) {
  if (!user) return { hit: true, allowed: false, effect: 'deny', reason: 'system_guard:unauthenticated' };
  const role = String(user.role || '').toLowerCase();
  if (role === 'tech') {
    if (
      targetNode === 'crm' || targetNode.startsWith('crm.')
      || targetNode === 'erp' || targetNode.startsWith('erp.')
      || targetNode === 'mail' || targetNode.startsWith('mail.')
      || /^wa\.slot\.[^.]+\.(?:send|cold|inbound)$/.test(targetNode)
    ) {
      return { hit: true, allowed: false, effect: 'deny', reason: 'system_guard:tech_zero_pii' };
    }
  }
  if (role === 'admin' && (targetNode === 'admin.permissions' || targetNode.startsWith('admin.permissions.'))) {
    return { hit: true, allowed: true, effect: 'allow', reason: 'system_guard:admin_anti_lockout' };
  }
  return { hit: false };
}

function createPermissionEngine(store) {
  const { db, isoNow, transaction } = store;

  db.exec(`
    CREATE TABLE IF NOT EXISTS permission_nodes (
      subject TEXT NOT NULL,
      node TEXT NOT NULL,
      effect TEXT NOT NULL CHECK (effect IN ('allow', 'deny')),
      note TEXT NOT NULL DEFAULT '',
      updated_by TEXT NOT NULL DEFAULT 'system',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (subject, node)
    );
    CREATE INDEX IF NOT EXISTS idx_perm_nodes_node ON permission_nodes(node);

    CREATE TABLE IF NOT EXISTS permission_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  function hasMeta(key) {
    return Boolean(db.prepare('SELECT 1 FROM permission_meta WHERE key = ?').get(key));
  }
  function setMeta(key, value) {
    db.prepare(`INSERT INTO permission_meta (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(key, String(value), isoNow());
  }

  function listRules({ subject = '' } = {}) {
    const rows = subject
      ? db.prepare('SELECT subject, node, effect, note, updated_by, updated_at FROM permission_nodes WHERE subject = ? ORDER BY node ASC').all(normalizeSubject(subject))
      : db.prepare('SELECT subject, node, effect, note, updated_by, updated_at FROM permission_nodes ORDER BY subject ASC, node ASC').all();
    return rows.map(r => ({
      subject: r.subject,
      node: r.node,
      effect: r.effect,
      compact: formatCompactRule(r),
      note: r.note || '',
      updatedBy: r.updated_by || 'system',
      updatedAt: r.updated_at || '',
    }));
  }

  function setRule({ subject, node, effect = 'allow', note = '', actorUserId = 'system' }) {
    const subj = normalizeSubject(subject);
    const parsed = parseRuleEntry(typeof node === 'string' && !effect ? node : { node, effect, note });
    const ts = isoNow();
    return transaction(() => {
      db.prepare(`INSERT INTO permission_nodes (subject, node, effect, note, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(subject, node) DO UPDATE SET
          effect = excluded.effect,
          note = excluded.note,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at`).run(subj, parsed.node, parsed.effect, parsed.note || cleanStr(note, 160), cleanStr(actorUserId, 80), ts);
      store.logAudit(actorUserId, 'permission.set', 'permission_node', `${subj}:${parsed.node}`, { effect: parsed.effect, note: parsed.note });
      return { subject: subj, node: parsed.node, effect: parsed.effect, compact: formatCompactRule(parsed), note: parsed.note, updatedBy: actorUserId, updatedAt: ts };
    });
  }

  function deleteRule({ subject, node, actorUserId = 'system' }) {
    const subj = normalizeSubject(subject);
    const clean = normalizeNode(String(node || '').replace(/^[+-]/, ''));
    return transaction(() => {
      const res = db.prepare('DELETE FROM permission_nodes WHERE subject = ? AND node = ?').run(subj, clean);
      if (res.changes > 0) {
        store.logAudit(actorUserId, 'permission.delete', 'permission_node', `${subj}:${clean}`, {});
      }
      return { deleted: res.changes > 0, subject: subj, node: clean };
    });
  }

  function replaceSubjectRules({ subject, rules, actorUserId = 'system' }) {
    const subj = normalizeSubject(subject);
    const rawList = typeof rules === 'string' ? rules.split(/\r?\n/) : (Array.isArray(rules) ? rules : null);
    if (!rawList) throw problem('invalid-request');
    const parsedMap = new Map();
    for (const item of rawList) {
      const p = parseRuleEntry(item);
      if (!p) continue;
      parsedMap.set(p.node, p);
    }
    const ts = isoNow();
    return transaction(() => {
      db.prepare('DELETE FROM permission_nodes WHERE subject = ?').run(subj);
      const ins = db.prepare(`INSERT INTO permission_nodes (subject, node, effect, note, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)`);
      for (const p of parsedMap.values()) {
        ins.run(subj, p.node, p.effect, p.note || '', cleanStr(actorUserId, 80), ts);
      }
      store.logAudit(actorUserId, 'permission.replace_subject', 'permission_subject', subj, { count: parsedMap.size });
      return listRules({ subject: subj });
    });
  }

  // Idempotent first-run bootstrap: seeds default role rules + default `user:<slotId> -> wa.slot.<slotId>.*` bindings
  // WITHOUT overwriting admin edits on restarts!
  function ensureSeeded({ users = [], slots = [] } = {}) {
    const ts = isoNow();
    transaction(() => {
      if (!hasMeta('defaults_roles_v1')) {
        const ins = db.prepare(`INSERT OR IGNORE INTO permission_nodes (subject, node, effect, note, updated_by, updated_at)
          VALUES (?, ?, ?, ?, 'system_seed', ?)`);
        for (const [subj, rules] of Object.entries(DEFAULT_ROLE_RULES)) {
          for (const r of rules) ins.run(subj, r.node, r.effect, r.note || '', ts);
        }
        setMeta('defaults_roles_v1', '1');
      }

      // Idempotently seed each agent's own matching OpenWA slot once (tracked per user so later admin revocation is respected!)
      const slotMap = new Map(slots.map(s => [String(s.slotId || s.slot_id || '').toLowerCase(), s]));
      for (const u of users) {
        if (!u || u.role !== 'agent' || !u.username) continue;
        const uname = String(u.username).toLowerCase();
        const seedKey = `seeded_agent_slot:${uname}`;
        if (hasMeta(seedKey)) continue;
        const matchedSlot = slotMap.get(uname);
        if (!matchedSlot) continue;
        const subj = `user:${uname}`;
        const existingSlotRule = db.prepare("SELECT 1 FROM permission_nodes WHERE subject = ? AND node LIKE 'wa.slot.%' LIMIT 1").get(subj);
        if (!existingSlotRule) {
          db.prepare(`INSERT OR IGNORE INTO permission_nodes (subject, node, effect, note, updated_by, updated_at)
            VALUES (?, ?, 'allow', ?, 'system_seed', ?)`).run(subj, `wa.slot.${uname}.*`, '默认绑定本人专属 OpenWA 容器节点', ts);
          const stage = matchedSlot.lifecycleStage || matchedSlot.lifecycle_stage;
          const dLimit = matchedSlot.dailyColdLimit ?? matchedSlot.daily_cold_limit;
          if (stage === 'warming' && Number(dLimit) === 0) {
            db.prepare(`INSERT OR IGNORE INTO permission_nodes (subject, node, effect, note, updated_by, updated_at)
              VALUES (?, ?, 'deny', ?, 'system_seed', ?)`).run(subj, `wa.slot.${uname}.cold`, '养号期禁止陌生首触', ts);
          }
        }
        setMeta(seedKey, '1');
      }
    });
  }

  // Evaluate a concrete target node for `user`, returning full deterministic trace (zero black-box ambiguity!).
  function explain(user, rawTargetNode) {
    const targetNode = normalizeNode(rawTargetNode);
    const floor = checkSystemFloor(user, targetNode);
    if (floor.hit) {
      return {
        targetNode,
        allowed: floor.allowed,
        effect: floor.effect,
        source: 'system_floor',
        reason: floor.reason,
        matchedRule: null,
        trace: [{ layer: 3, source: 'system_floor', node: targetNode, effect: floor.effect, reason: floor.reason, specificity: 99999 }],
      };
    }

    const roleSubject = `role:${String(user.role || '').toLowerCase()}`;
    const userSubject = user.username ? `user:${String(user.username).toLowerCase()}` : '';
    const subjects = userSubject ? [roleSubject, userSubject] : [roleSubject];
    const placeholders = subjects.map(() => '?').join(', ');
    const rows = db.prepare(`SELECT subject, node, effect, note FROM permission_nodes WHERE subject IN (${placeholders})`).all(...subjects);

    const candidates = [];
    for (const r of rows) {
      const spec = matchSpecificity(r.node, targetNode);
      if (spec < 0) continue;
      const layer = r.subject.startsWith('user:') ? 2 : 1;
      candidates.push({
        layer,
        subject: r.subject,
        node: r.node,
        compact: formatCompactRule(r),
        effect: r.effect,
        note: r.note || '',
        specificity: spec,
      });
    }

    // Strict 3-axis sort:
    //   1) layer DESC (`user:*` > `role:*`)
    //   2) specificity DESC (more exact segments > narrower wildcard > broader wildcard)
    //   3) effect (`deny` > `allow`)
    candidates.sort((a, b) => {
      if (b.layer !== a.layer) return b.layer - a.layer;
      if (b.specificity !== a.specificity) return b.specificity - a.specificity;
      if (a.effect !== b.effect) return a.effect === 'deny' ? -1 : 1;
      return a.node.localeCompare(b.node);
    });

    if (!candidates.length) {
      return {
        targetNode,
        allowed: false,
        effect: 'default_deny',
        source: 'default',
        reason: '未命中任何允许节点（默认拒绝）',
        matchedRule: null,
        trace: [],
      };
    }

    const winner = candidates[0];
    return {
      targetNode,
      allowed: winner.effect === 'allow',
      effect: winner.effect,
      source: winner.layer === 2 ? 'user_override' : 'role_default',
      reason: `${winner.subject} 命中 ${winner.compact}（权重 ${winner.specificity}）`,
      matchedRule: winner,
      trace: candidates,
    };
  }

  function can(user, targetNode) {
    return explain(user, targetNode).allowed;
  }

  // Returns true ONLY when an explicit user-level `deny` rule blocked this node (useful to enforce hard blocks over inherited sticky routes).
  function hasExplicitDeny(user, targetNode) {
    const res = explain(user, targetNode);
    return !res.allowed && (res.effect === 'deny' && res.source !== 'default');
  }

  function exportConfig() {
    const all = listRules();
    const subjects = {};
    for (const r of all) {
      if (!subjects[r.subject]) subjects[r.subject] = [];
      subjects[r.subject].push(r.compact);
    }
    return {
      version: 1,
      exportedAt: isoNow(),
      subjects,
    };
  }

  function importConfig(payload, { mode = 'replace', actorUserId = 'system' } = {}) {
    if (!payload || typeof payload !== 'object' || !payload.subjects || typeof payload.subjects !== 'object') {
      throw problem('invalid-request');
    }
    if (!['replace', 'merge'].includes(mode)) throw problem('invalid-request');
    const validated = new Map();
    for (const [rawSubj, list] of Object.entries(payload.subjects)) {
      const subj = normalizeSubject(rawSubj);
      const arr = typeof list === 'string' ? list.split(/\r?\n/) : (Array.isArray(list) ? list : null);
      if (!arr) throw problem('invalid-request');
      const map = new Map();
      for (const entry of arr) {
        const p = parseRuleEntry(entry);
        if (p) map.set(p.node, p);
      }
      validated.set(subj, map);
    }

    const ts = isoNow();
    return transaction(() => {
      if (mode === 'replace') {
        db.prepare('DELETE FROM permission_nodes').run();
      }
      const upsert = db.prepare(`INSERT INTO permission_nodes (subject, node, effect, note, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(subject, node) DO UPDATE SET
          effect = excluded.effect,
          note = excluded.note,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at`);
      let total = 0;
      for (const [subj, map] of validated.entries()) {
        if (mode === 'merge') db.prepare('DELETE FROM permission_nodes WHERE subject = ?').run(subj);
        for (const p of map.values()) {
          upsert.run(subj, p.node, p.effect, p.note || '', cleanStr(actorUserId, 80), ts);
          total += 1;
        }
      }
      setMeta('defaults_roles_v1', '1');
      store.logAudit(actorUserId, 'permission.import', 'permission_config', mode, { subjects: validated.size, rules: total });
      return exportConfig();
    });
  }

  // Resolve all enabled agents who hold `wa.slot.<slotId>.inbound` (drives OpenWA container -> agent stranger routing!).
  function resolveSlotInboundAgents(slotId, users = []) {
    const sid = cleanStr(slotId, 40).toLowerCase();
    if (!sid) return [];
    const targetNode = `wa.slot.${sid}.inbound`;
    const matched = [];
    for (const u of users) {
      if (!u || u.disabled || u.role !== 'agent' || !u.username) continue;
      if (can(u, targetNode)) matched.push(u.username);
    }
    return matched;
  }

  return {
    NODE_CATALOG,
    DEFAULT_ROLE_RULES,
    normalizeSubject,
    normalizeNode,
    parseRuleEntry,
    formatCompactRule,
    matchSpecificity,
    ensureSeeded,
    listRules,
    setRule,
    deleteRule,
    replaceSubjectRules,
    explain,
    can,
    hasExplicitDeny,
    exportConfig,
    importConfig,
    resolveSlotInboundAgents,
  };
}

module.exports = {
  createPermissionEngine,
  NODE_CATALOG,
  DEFAULT_ROLE_RULES,
  normalizeSubject,
  normalizeNode,
  parseRuleEntry,
  formatCompactRule,
  matchSpecificity,
};
