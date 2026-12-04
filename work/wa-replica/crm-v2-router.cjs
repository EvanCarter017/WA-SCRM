// WA-SCRM V2 WhatsApp Pool Middleware Router, Anti-Ban Warm-up Rate Guard,
// Human-Confirmed Slot Retirement -> Public Rescue Pool, Gap-Window Blackbox Ingest,
// and ACL Ownership / Collaboration Workflows.
'use strict';

const {
  problem,
  cleanStr,
  normalizePhone,
  normalizeJid,
  makeId,
  SLOT_STAGES,
  SLOT_CONNS,
  SLOT_ID_RE,
  POOL_TAG_RE,
} = require('./crm-v2-store.cjs');

const DEFAULT_LIMITS = {
  warming: { hourly: 2, daily: 5, warmingDays: 14 },
  active: { hourly: 8, daily: 30, warmingDays: 0 },
  paused: { hourly: 0, daily: 0, warmingDays: 0 },
  dead: { hourly: 0, daily: 0, warmingDays: 0 },
};

const P0_WINDOW_MS = 7 * 24 * 3600 * 1000;
const P1_WINDOW_MS = 30 * 24 * 3600 * 1000;

function hourBucket(ms) {
  return new Date(ms).toISOString().slice(0, 13); // YYYY-MM-DDTHH
}

function dayBucket(ms) {
  return new Date(ms).toISOString().slice(0, 10); // YYYY-MM-DD
}

function createCrmRouter(store, { perms = null, listUsers = null } = {}) {
  const { db, now, isoNow, transaction } = store;

  function getSlot(slotId) {
    const row = db.prepare('SELECT * FROM wa_slots WHERE slot_id = ?').get(cleanStr(slotId, 40));
    return store.hydrateSlot(row);
  }

  function listSlots({ poolTag = '', includeDead = true } = {}) {
    const clauses = [];
    const params = [];
    if (poolTag) { clauses.push('pool_tag = ?'); params.push(cleanStr(poolTag, 40).toLowerCase()); }
    if (!includeDead) clauses.push("lifecycle_stage <> 'dead'");
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    const slots = db.prepare(`SELECT * FROM wa_slots ${where} ORDER BY slot_id ASC`).all(...params).map(store.hydrateSlot);
    const activeCounts = new Map();
    for (const r of db.prepare("SELECT slot_id, COUNT(*) AS cnt FROM customer_wa_routes WHERE status = 'active' GROUP BY slot_id").all()) {
      activeCounts.set(r.slot_id, Number(r.cnt) || 0);
    }
    const deadCounts = new Map();
    for (const r of db.prepare("SELECT slot_id, COUNT(*) AS cnt FROM customer_wa_routes WHERE status = 'slot_dead' GROUP BY slot_id").all()) {
      deadCounts.set(r.slot_id, Number(r.cnt) || 0);
    }
    const curHour = hourBucket(now());
    const curDay = dayBucket(now());
    return slots.map(s => {
      const hourUsed = s.coldHourBucket === curHour ? s.coldHourUsed : 0;
      const dayUsed = s.coldDayBucket === curDay ? s.coldDayUsed : 0;
      return {
        ...s,
        coldHourUsed: hourUsed,
        coldDayUsed: dayUsed,
        hourlyRemaining: Math.max(0, s.hourlyColdLimit - hourUsed),
        dailyRemaining: Math.max(0, s.dailyColdLimit - dayUsed),
        activeCustomerCount: activeCounts.get(s.slotId) || 0,
        pendingRescueRouteCount: deadCounts.get(s.slotId) || 0,
      };
    });
  }

  // Register or initialize a WhatsApp slot into the pool (defaults new numbers to warming stage!).
  function registerSlot({
    slotId,
    poolTag = 'default',
    displayName = '',
    phoneE164 = '',
    lifecycleStage = 'warming',
    connectionState = 'offline',
    warmingDays,
    hourlyColdLimit,
    dailyColdLimit,
    meta = {},
    actorUserId = 'system',
  }) {
    const sid = cleanStr(slotId, 40).toLowerCase();
    const ptag = cleanStr(poolTag || 'default', 40).toLowerCase();
    if (!SLOT_ID_RE.test(sid)) throw problem('invalid-slot-id');
    if (!POOL_TAG_RE.test(ptag)) throw problem('invalid-pool-tag');
    if (!SLOT_STAGES.includes(lifecycleStage)) throw problem('invalid-stage');
    if (!SLOT_CONNS.includes(connectionState)) throw problem('invalid-connection-state');

    const defaults = DEFAULT_LIMITS[lifecycleStage];
    const hLimit = hourlyColdLimit !== undefined ? Math.max(0, Math.floor(Number(hourlyColdLimit) || 0)) : defaults.hourly;
    const dLimit = dailyColdLimit !== undefined ? Math.max(0, Math.floor(Number(dailyColdLimit) || 0)) : defaults.daily;
    const wDays = warmingDays !== undefined ? Math.max(0, Math.floor(Number(warmingDays) || 0)) : defaults.warmingDays;
    const warmingUntil = lifecycleStage === 'warming' && wDays > 0 ? new Date(now() + wDays * 24 * 3600 * 1000).toISOString() : null;
    const normPhone = normalizePhone(phoneE164).e164;
    const ts = isoNow();

    return transaction(() => {
      const existing = getSlot(sid);
      if (existing) {
        db.prepare(`UPDATE wa_slots SET
          pool_tag = ?, display_name = COALESCE(NULLIF(?, ''), display_name),
          phone_e164 = COALESCE(NULLIF(?, ''), phone_e164),
          updated_at = ? WHERE slot_id = ?`).run(ptag, cleanStr(displayName, 80), normPhone, ts, sid);
        return getSlot(sid);
      }
      db.prepare(`INSERT INTO wa_slots (
        slot_id, pool_tag, display_name, phone_e164, lifecycle_stage, connection_state,
        warming_until, hourly_cold_limit, daily_cold_limit, meta_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        sid, ptag, cleanStr(displayName || sid, 80), normPhone, lifecycleStage, connectionState,
        warmingUntil, hLimit, dLimit, JSON.stringify(meta || {}), ts, ts
      );
      store.logAudit(actorUserId, 'slot.register', 'wa_slot', sid, { poolTag: ptag, lifecycleStage, connectionState, hourlyColdLimit: hLimit, dailyColdLimit: dLimit });
      return getSlot(sid);
    });
  }

  // Admin / Tech updates poolTag, lifecycleStage (warming <-> active <-> paused; dead requires retireSlot!), or rate limits.
  function updateSlotConfig(slotId, patch = {}, actorUserId = 'system') {
    const sid = cleanStr(slotId, 40).toLowerCase();
    return transaction(() => {
      const cur = getSlot(sid);
      if (!cur) throw problem('not-found');
      if (patch.lifecycleStage === 'dead') {
        throw problem('use-retire-endpoint');
      }
      if (cur.lifecycleStage === 'dead' && patch.lifecycleStage && patch.lifecycleStage !== 'dead' && !patch.reactivateFromDead) {
        throw problem('slot-already-dead');
      }
      const nextPool = patch.poolTag !== undefined ? cleanStr(patch.poolTag, 40).toLowerCase() : cur.poolTag;
      if (!POOL_TAG_RE.test(nextPool)) throw problem('invalid-pool-tag');
      const nextStage = patch.lifecycleStage !== undefined ? patch.lifecycleStage : cur.lifecycleStage;
      if (!SLOT_STAGES.includes(nextStage)) throw problem('invalid-stage');
      const nextConn = patch.connectionState !== undefined ? patch.connectionState : cur.connectionState;
      if (!SLOT_CONNS.includes(nextConn)) throw problem('invalid-connection-state');

      const stageDefaults = DEFAULT_LIMITS[nextStage];
      let nextHourly = patch.hourlyColdLimit !== undefined ? Math.max(0, Math.floor(Number(patch.hourlyColdLimit) || 0)) : cur.hourlyColdLimit;
      let nextDaily = patch.dailyColdLimit !== undefined ? Math.max(0, Math.floor(Number(patch.dailyColdLimit) || 0)) : cur.dailyColdLimit;
      // When promoting warming -> active without explicit limits, upgrade default caps if they were still at warming defaults
      if (cur.lifecycleStage === 'warming' && nextStage === 'active' && patch.hourlyColdLimit === undefined && cur.hourlyColdLimit <= DEFAULT_LIMITS.warming.hourly) {
        nextHourly = stageDefaults.hourly;
      }
      if (cur.lifecycleStage === 'warming' && nextStage === 'active' && patch.dailyColdLimit === undefined && cur.dailyColdLimit <= DEFAULT_LIMITS.warming.daily) {
        nextDaily = stageDefaults.daily;
      }
      const nextWarmingUntil = patch.warmingUntil !== undefined
        ? (patch.warmingUntil ? cleanStr(patch.warmingUntil, 40) : null)
        : (nextStage === 'active' ? null : cur.warmingUntil);
      const nextName = patch.displayName !== undefined ? cleanStr(patch.displayName, 80) : cur.displayName;
      const nextPhone = patch.phoneE164 !== undefined ? normalizePhone(patch.phoneE164).e164 : cur.phoneE164;

      db.prepare(`UPDATE wa_slots SET
        pool_tag = ?, display_name = ?, phone_e164 = ?, lifecycle_stage = ?, connection_state = ?,
        warming_until = ?, hourly_cold_limit = ?, daily_cold_limit = ?, updated_at = ?
        WHERE slot_id = ?`).run(
        nextPool, nextName, nextPhone, nextStage, nextConn, nextWarmingUntil, nextHourly, nextDaily, isoNow(), sid
      );
      store.logAudit(actorUserId, 'slot.update', 'wa_slot', sid, {
        poolTag: nextPool, lifecycleStage: nextStage, connectionState: nextConn, hourlyColdLimit: nextHourly, dailyColdLimit: nextDaily,
      });
      return getSlot(sid);
    });
  }

  // System telemetry hook: ONLY updates connection_state and raises alerts.
  // HARD GUARDRAIL: NEVER marks a slot dead, NEVER unbinds customer routes, NEVER releases customers to public pool!
  function reportSlotConnectionState(slotId, connectionState, { detail = '' } = {}) {
    const sid = cleanStr(slotId, 40).toLowerCase();
    if (!['online', 'offline', 'attention_needed'].includes(connectionState)) throw problem('invalid-connection-state');
    return transaction(() => {
      const cur = getSlot(sid);
      if (!cur) throw problem('not-found');
      if (cur.lifecycleStage === 'dead') {
        // Dead slot stays dead until explicit admin action; still log if it unexpectedly came online
        if (connectionState === 'online') {
          store.addNotification({
            userId: '__supervisors__',
            kind: 'slot_revived_warning',
            title: `已报废通道 ${cur.displayName || sid} 检测到重新连线`,
            body: '该通道此前已标记报废，如申诉解封成功请在号池管理中确认处理；期间拉回的消息会自动归并回原客户 cuid。',
            payload: { slotId: sid, detail: cleanStr(detail, 200) },
          });
        }
        return cur;
      }
      const prev = cur.connectionState;
      db.prepare('UPDATE wa_slots SET connection_state = ?, updated_at = ? WHERE slot_id = ?').run(connectionState, isoNow(), sid);
      if (prev === 'online' && (connectionState === 'offline' || connectionState === 'attention_needed')) {
        const affected = Number(db.prepare("SELECT COUNT(*) AS cnt FROM customer_wa_routes WHERE slot_id = ? AND status = 'active'").get(sid)?.cnt) || 0;
        store.addNotification({
          userId: '__supervisors__',
          kind: 'slot_offline',
          title: `WA 通道 ${cur.displayName || sid} 离线待核查`,
          body: `受影响活跃路由 ${affected} 条。系统已暂停该通道发送并完整保留客户归属与绑定，请核查实体手机状态后再决定重连或手动报废。`,
          payload: { slotId: sid, connectionState, affectedRoutes: affected, detail: cleanStr(detail, 200) },
        });
      }
      return getSlot(sid);
    });
  }

  // Compute rescue priority (P0 / P1 / P2) for a customer based on recent activity, open orders, or open followups.
  function computeRescuePriority(cuid) {
    const c = store.getCustomer(cuid);
    if (!c) return 'P2';
    const t = now();
    const actMs = Date.parse(c.lastActivityAt || '') || 0;
    const hasUrgentOrder = Boolean(db.prepare(`SELECT 1 FROM orders WHERE cuid = ? AND (order_status IN ('abandoned', 'pending') OR fulfillment_status IN ('exception', 'expired')) LIMIT 1`).get(cuid));
    const hasOpenFollowup = Boolean(db.prepare("SELECT 1 FROM followups WHERE cuid = ? AND status = 'open' LIMIT 1").get(cuid));
    if (hasUrgentOrder || hasOpenFollowup || (actMs > 0 && t - actMs <= P0_WINDOW_MS)) return 'P0';
    if (actMs > 0 && t - actMs <= P1_WINDOW_MS) return 'P1';
    return 'P2';
  }

  // Zero-PII preview before human-confirmed permanent slot retirement.
  function previewSlotRetirement(slotId) {
    const sid = cleanStr(slotId, 40).toLowerCase();
    const slot = getSlot(sid);
    if (!slot) throw problem('not-found');
    const routes = db.prepare("SELECT cuid FROM customer_wa_routes WHERE slot_id = ? AND status = 'active'").all(sid);
    const uniqueCuids = [...new Set(routes.map(r => r.cuid))];
    let p0 = 0, p1 = 0, p2 = 0;
    const owners = new Set();
    for (const cuid of uniqueCuids) {
      const p = computeRescuePriority(cuid);
      if (p === 'P0') p0++;
      else if (p === 'P1') p1++;
      else p2++;
      const c = store.getCustomer(cuid);
      if (c?.ownerUserId) owners.add(c.ownerUserId);
    }
    return {
      slotId: sid,
      displayName: slot.displayName,
      poolTag: slot.poolTag,
      lifecycleStage: slot.lifecycleStage,
      connectionState: slot.connectionState,
      alreadyDead: slot.lifecycleStage === 'dead',
      totalAffectedCustomers: uniqueCuids.length,
      totalAffectedRoutes: routes.length,
      breakdown: { P0: p0, P1: p1, P2: p2 },
      ownersAffectedCount: owners.size,
    };
  }

  // HUMAN-CONFIRMED permanent slot retirement.
  // mode: 'release_to_pool' (default: clears owner_user_id -> rescue_pool, preserves previous_owner_user_id + Layer 1 tier/tags + archives Layer 2 prefs)
  //       'keep_owner'      (keeps owner_user_id intact, only marks WA route slot_dead for rebinding)
  function retireSlot({ slotId, actorUserId, reason = 'banned', mode = 'release_to_pool' }) {
    const sid = cleanStr(slotId, 40).toLowerCase();
    if (!['release_to_pool', 'keep_owner'].includes(mode)) throw problem('invalid-request');
    if (!cleanStr(actorUserId, 80)) throw problem('invalid-request');

    return transaction(() => {
      const slot = getSlot(sid);
      if (!slot) throw problem('not-found');
      const ts = isoNow();
      db.prepare(`UPDATE wa_slots SET
        lifecycle_stage = 'dead', connection_state = 'dead',
        hourly_cold_limit = 0, daily_cold_limit = 0,
        retired_at = ?, retired_by = ?, retired_reason = ?, updated_at = ?
        WHERE slot_id = ?`).run(ts, cleanStr(actorUserId, 80), cleanStr(reason, 200), ts, sid);

      const routes = db.prepare("SELECT id, cuid FROM customer_wa_routes WHERE slot_id = ? AND status = 'active'").all(sid);
      const uniqueCuids = [...new Set(routes.map(r => r.cuid))];
      const counts = { P0: 0, P1: 0, P2: 0 };

      for (const r of routes) {
        db.prepare("UPDATE customer_wa_routes SET status = 'slot_dead', updated_at = ? WHERE id = ?").run(ts, r.id);
      }

      for (const cuid of uniqueCuids) {
        const c = store.getCustomer(cuid);
        if (!c) continue;
        // Does this customer STILL have another live active WA route on a different slot?
        const otherActive = db.prepare(`SELECT r.id FROM customer_wa_routes r
          JOIN wa_slots s ON s.slot_id = r.slot_id
          WHERE r.cuid = ? AND r.status = 'active' AND s.lifecycle_stage <> 'dead' LIMIT 1`).get(cuid);
        const priority = computeRescuePriority(cuid);
        counts[priority]++;
        if (otherActive) {
          // Customer still reachable via another healthy slot; just promote that route to primary
          db.prepare('UPDATE customer_wa_routes SET is_primary = 1, updated_at = ? WHERE id = ?').run(ts, otherActive.id);
          continue;
        }
        if (mode === 'release_to_pool') {
          const prevOwner = c.ownerUserId || c.previousOwnerUserId || null;
          db.prepare(`UPDATE customers SET
            owner_user_id = NULL,
            previous_owner_user_id = ?,
            pool_status = 'rescue_pool',
            pool_reason = ?,
            rescue_priority = ?,
            updated_at = ?
            WHERE cuid = ?`).run(prevOwner, `wa_slot_dead:${sid}`, priority, ts, cuid);
          // Revoke old 'owner' ACL row (Layer 2 user_customer_prefs stays untouched & archived!)
          db.prepare("DELETE FROM customer_permissions WHERE cuid = ? AND role_type = 'owner'").run(cuid);
        } else {
          db.prepare(`UPDATE customers SET
            pool_reason = ?,
            rescue_priority = ?,
            updated_at = ?
            WHERE cuid = ?`).run(`wa_slot_dead_keep_owner:${sid}`, priority, ts, cuid);
        }
      }

      const summary = {
        slotId: sid,
        mode,
        reason: cleanStr(reason, 200),
        retiredAt: ts,
        retiredBy: cleanStr(actorUserId, 80),
        affectedCustomers: uniqueCuids.length,
        affectedRoutes: routes.length,
        breakdown: counts,
      };
      store.logAudit(actorUserId, 'slot.retire', 'wa_slot', sid, summary);
      store.addNotification({
        userId: '__supervisors__',
        kind: 'slot_retired',
        title: `WA 通道 ${slot.displayName || sid} 已人工确认报废`,
        body: mode === 'release_to_pool'
          ? `已释放 ${uniqueCuids.length} 位客户进入公海抢救池（P0:${counts.P0} / P1:${counts.P1} / P2:${counts.P2}），原归属记录与历史聊天均完整保留。`
          : `已标记 ${uniqueCuids.length} 位客户通道待重绑（保留原客服归属，P0:${counts.P0} / P1:${counts.P1} / P2:${counts.P2}）。`,
        payload: summary,
      });
      return summary;
    });
  }

  // ---- Bidirectional Sticky Routing & Cold-Outreach Rate Guard ----
  function getActiveRoutes(cuid) {
    return db.prepare(`SELECT r.* FROM customer_wa_routes r
      WHERE r.cuid = ? AND r.status = 'active'
      ORDER BY r.is_primary DESC, r.locked_at ASC`).all(cuid).map(store.hydrateRoute);
  }

  function getAllRoutes(cuid) {
    return db.prepare('SELECT * FROM customer_wa_routes WHERE cuid = ? ORDER BY created_at DESC').all(cuid).map(store.hydrateRoute);
  }

  // Select best healthy slot in poolTag for COLD outreach (brand-new contact or rescue rebind).
  // Strictly prefers 'active' mature slots over 'warming' slots, enforces hourly & daily caps,
  // and NEVER selects dead, paused, offline, or 0-quota slots (e.g. lijun in risk-control warming).
  function selectColdOutreachSlot({ poolTag = 'default', preferredSlotId = '', allowWarmingFallback = true } = {}) {
    const ptag = cleanStr(poolTag || 'default', 40).toLowerCase();
    const allInPool = listSlots({ poolTag: ptag, includeDead: false });
    const eligible = allInPool.filter(s =>
      (s.lifecycleStage === 'active' || s.lifecycleStage === 'warming') &&
      s.connectionState === 'online' &&
      s.hourlyColdLimit > 0 &&
      s.dailyColdLimit > 0 &&
      s.hourlyRemaining > 0 &&
      s.dailyRemaining > 0
    );

    const activeEligible = eligible.filter(s => s.lifecycleStage === 'active');
    const warmingEligible = allowWarmingFallback ? eligible.filter(s => s.lifecycleStage === 'warming') : [];
    const candidates = activeEligible.length ? activeEligible : warmingEligible;

    if (!candidates.length) {
      return { ok: false, reason: 'no-available-slot-in-pool', poolTag: ptag };
    }

    const pref = cleanStr(preferredSlotId, 40).toLowerCase();
    if (pref) {
      const hit = candidates.find(s => s.slotId === pref);
      if (hit) return { ok: true, slot: hit, tier: hit.lifecycleStage };
    }

    // Weighted least-loaded: lowest utilization ratio today, then lowest active customer count, then slotId
    candidates.sort((a, b) => {
      const ratioA = a.dailyColdLimit > 0 ? a.coldDayUsed / a.dailyColdLimit : 1;
      const ratioB = b.dailyColdLimit > 0 ? b.coldDayUsed / b.dailyColdLimit : 1;
      if (Math.abs(ratioA - ratioB) > 0.0001) return ratioA - ratioB;
      if (a.activeCustomerCount !== b.activeCustomerCount) return a.activeCustomerCount - b.activeCustomerCount;
      return a.slotId < b.slotId ? -1 : 1;
    });
    return { ok: true, slot: candidates[0], tier: candidates[0].lifecycleStage };
  }

  // Resolve outbound WA channel for a customer (cuid).
  // 1) If customer already has a locked active route -> STRICT sticky routing (warm reply, 0 cold quota consumed!).
  //    If that locked slot is temporarily offline/paused -> DO NOT randomly jump to another slot! Return slot-offline.
  // 2) If customer has no active route (new unlinked customer OR previous slot was retired dead) ->
  //    Pick an optimal healthy slot via selectColdOutreachSlot (mature active slots first, rate-guarded).
  function resolveOutboundRoute(cuid, { brandTag = 'default', preferredSlotId = '', allowColdSelect = true, allowWarmingFallback = true } = {}) {
    const customer = store.getCustomer(cuid);
    if (!customer) throw problem('not-found');
    const btag = cleanStr(brandTag || 'default', 40).toLowerCase();
    const activeRoutes = getActiveRoutes(cuid);
    const matching = activeRoutes.find(r => r.brandTag === btag) || activeRoutes[0] || null;

    if (matching) {
      const slot = getSlot(matching.slotId);
      if (!slot || slot.lifecycleStage === 'dead') {
        // Stale active marker on a dead slot; fall through to rebind path
      } else if (slot.connectionState !== 'online' || slot.lifecycleStage === 'paused') {
        return {
          ok: false,
          mode: 'sticky_blocked',
          reason: slot.lifecycleStage === 'paused' ? 'slot-paused' : 'slot-offline',
          route: matching,
          slot,
        };
      } else {
        return {
          ok: true,
          mode: 'sticky',
          isColdOutreach: false,
          route: matching,
          slot,
        };
      }
    }

    if (!allowColdSelect) {
      return { ok: false, mode: 'unlinked', reason: 'no-active-route' };
    }
    const picked = selectColdOutreachSlot({ poolTag: btag, preferredSlotId, allowWarmingFallback });
    if (!picked.ok) {
      return { ok: false, mode: 'cold_blocked', reason: picked.reason, poolTag: btag };
    }
    const deadRoutes = db.prepare("SELECT * FROM customer_wa_routes WHERE cuid = ? AND status = 'slot_dead'").all(cuid).map(store.hydrateRoute);
    return {
      ok: true,
      mode: deadRoutes.length ? 'failover_rebind' : 'cold_outreach',
      isColdOutreach: true,
      slot: picked.slot,
      previousDeadRoutes: deadRoutes,
    };
  }

  // Lock cuid <-> slotId bidirectionally. When consumeColdQuota=true (confirmed outbound cold send),
  // atomically checks & increments the slot's hourly & daily cold-outreach counters.
  function lockRoute({
    cuid,
    slotId,
    brandTag = 'default',
    phoneE164 = '',
    targetJid = '',
    isPrimary = true,
    consumeColdQuota = false,
    actorUserId = 'system',
  }) {
    const sid = cleanStr(slotId, 40).toLowerCase();
    const btag = cleanStr(brandTag || 'default', 40).toLowerCase();
    return transaction(() => {
      const customer = store.getCustomer(cuid);
      const slot = getSlot(sid);
      if (!customer || !slot) throw problem('not-found');
      const ts = isoNow();
      const normPhone = normalizePhone(phoneE164 || customer.primaryPhone || targetJid).e164;
      const normJid = normalizeJid(targetJid) || (normPhone ? normPhone.slice(1) + '@c.us' : '');

      // Check existing active route on same (cuid, slotId)
      const existing = db.prepare("SELECT * FROM customer_wa_routes WHERE cuid = ? AND slot_id = ? AND status = 'active'").get(cuid, sid);
      if (existing) {
        if (normJid || normPhone) {
          db.prepare('UPDATE customer_wa_routes SET phone_e164 = COALESCE(NULLIF(?, \'\'), phone_e164), target_jid = COALESCE(NULLIF(?, \'\'), target_jid), updated_at = ? WHERE id = ?')
            .run(normPhone, normJid, ts, existing.id);
        }
        if (normJid) upsertJidAlias(sid, normJid, cuid, normPhone);
        return store.hydrateRoute(db.prepare('SELECT * FROM customer_wa_routes WHERE id = ?').get(existing.id));
      }

      if (consumeColdQuota) {
        if (slot.lifecycleStage === 'dead' || slot.lifecycleStage === 'paused' || slot.connectionState !== 'online') {
          throw problem('slot-unavailable');
        }
        const curH = hourBucket(now());
        const curD = dayBucket(now());
        const usedH = slot.coldHourBucket === curH ? slot.coldHourUsed : 0;
        const usedD = slot.coldDayBucket === curD ? slot.coldDayUsed : 0;
        if (usedH >= slot.hourlyColdLimit || usedD >= slot.dailyColdLimit) {
          throw problem('cold-outreach-quota-exceeded', { slotId: sid, usedH, hourlyLimit: slot.hourlyColdLimit, usedD, dailyLimit: slot.dailyColdLimit });
        }
        db.prepare('UPDATE wa_slots SET cold_hour_bucket = ?, cold_hour_used = ?, cold_day_bucket = ?, cold_day_used = ?, updated_at = ? WHERE slot_id = ?')
          .run(curH, usedH + 1, curD, usedD + 1, ts, sid);
      }

      if (isPrimary) {
        db.prepare("UPDATE customer_wa_routes SET is_primary = 0 WHERE cuid = ? AND brand_tag = ? AND status = 'active'").run(cuid, btag);
      }

      const routeId = makeId('rt', now());
      db.prepare(`INSERT INTO customer_wa_routes (
        id, cuid, slot_id, brand_tag, phone_e164, target_jid, status, is_primary, locked_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`).run(
        routeId, cuid, sid, btag, normPhone, normJid, isPrimary ? 1 : 0, ts, ts, ts
      );

      // Transition any prior slot_dead routes to migrated_out pointing to this new route
      db.prepare("UPDATE customer_wa_routes SET status = 'migrated_out', migrated_at = ?, migrated_to_route_id = ?, updated_at = ? WHERE cuid = ? AND status = 'slot_dead'")
        .run(ts, routeId, ts, cuid);

      if (normJid) upsertJidAlias(sid, normJid, cuid, normPhone);
      if (normPhone && !store.findCuidByIdentity('phone', normPhone)) {
        try { store.bindIdentity(cuid, 'phone', normPhone); } catch {}
      }
      db.prepare("UPDATE customers SET wa_status = 'registered', rescue_priority = '', pool_reason = CASE WHEN pool_reason LIKE 'wa_slot_dead%' THEN '' ELSE pool_reason END, updated_at = ? WHERE cuid = ?").run(ts, cuid);
      store.logAudit(actorUserId, 'route.lock', 'customer', cuid, { routeId, slotId: sid, brandTag: btag, consumeColdQuota });
      return store.hydrateRoute(db.prepare('SELECT * FROM customer_wa_routes WHERE id = ?').get(routeId));
    });
  }

  function upsertJidAlias(slotId, jid, cuid, phoneE164 = '') {
    const sid = cleanStr(slotId, 40).toLowerCase();
    const nj = normalizeJid(jid);
    if (!sid || !nj || !cuid) return;
    const np = normalizePhone(phoneE164 || nj).e164;
    db.prepare(`INSERT INTO wa_jid_aliases (slot_id, jid, cuid, phone_e164, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(slot_id, jid) DO UPDATE SET
        cuid = excluded.cuid,
        phone_e164 = COALESCE(NULLIF(excluded.phone_e164, ''), wa_jid_aliases.phone_e164),
        updated_at = excluded.updated_at`).run(sid, nj, cuid, np, isoNow());
  }

  // Resolve inbound WA event to cuid (immune to @c.us <-> @lid drift & works even in public/rescue pool gap window!).
  function ingestInboundWhatsApp({
    slotId,
    phone = '',
    jid = '',
    lid = '',
    senderName = '',
    externalMsgId = '',
    bodyText = '',
    translatedText = '',
    media = {},
    sentAt = '',
  }) {
    const sid = cleanStr(slotId, 40).toLowerCase();
    return transaction(() => {
      const slot = getSlot(sid);
      if (!slot) throw problem('unknown-slot', { slotId: sid });
      const normPhone = normalizePhone(phone || jid).e164;
      const normJid = normalizeJid(jid);
      const normLid = normalizeJid(lid) || (normJid.endsWith('@lid') ? normJid : '');

      let cuid = null;
      if (normJid) {
        const alias = db.prepare('SELECT cuid FROM wa_jid_aliases WHERE slot_id = ? AND jid = ?').get(sid, normJid);
        if (alias) cuid = alias.cuid;
      }
      if (!cuid && normLid) {
        const aliasLid = db.prepare('SELECT cuid FROM wa_jid_aliases WHERE slot_id = ? AND jid = ?').get(sid, normLid);
        if (aliasLid) cuid = aliasLid.cuid;
      }
      if (!cuid && normPhone) {
        cuid = store.findCuidByIdentity('phone', normPhone);
      }
      if (!cuid && normLid) {
        cuid = store.findCuidByIdentity('wa_lid', normLid);
      }

      let createdCustomer = false;
      let sharedInboundAgents = [];
      if (!cuid) {
        // Permission-node driven stranger inbound routing:
        // If exactly 1 enabled agent holds `wa.slot.<slotId>.inbound`, auto-assign straight to their /inbox;
        // if 0 or >=2 agents hold it (shared pool number), route to public_pool and notify holders + supervisors!
        const inboundAgents = perms && typeof listUsers === 'function'
          ? perms.resolveSlotInboundAgents(sid, listUsers())
          : [];
        const autoOwner = inboundAgents.length === 1 ? inboundAgents[0] : null;
        if (inboundAgents.length >= 2) sharedInboundAgents = inboundAgents;
        const up = store.upsertCustomer({
          name: cleanStr(senderName || normPhone || normLid || 'WhatsApp 客户', 120),
          phone: normPhone,
          waLid: normLid,
          waStatus: 'registered',
          ownerUserId: autoOwner,
          poolStatus: autoOwner ? 'assigned' : 'public_pool',
          poolReason: autoOwner ? '' : `wa_inbound:${sid}`,
          source: `wa:${sid}`,
          lastActivityAt: sentAt || isoNow(),
        });
        cuid = up.cuid;
        createdCustomer = up.created;
      } else {
        // Enrich missing phone / lid identities on existing cuid (fixes @c.us <-> @lid split forever!)
        const cur = store.getCustomer(cuid);
        if (normPhone && !cur.primaryPhone) {
          db.prepare("UPDATE customers SET primary_phone = ?, wa_status = 'registered', updated_at = ? WHERE cuid = ?").run(normPhone, isoNow(), cuid);
        } else if (cur.waStatus !== 'registered') {
          db.prepare("UPDATE customers SET wa_status = 'registered', updated_at = ? WHERE cuid = ?").run(isoNow(), cuid);
        }
        if (normPhone && !store.findCuidByIdentity('phone', normPhone)) {
          try { store.bindIdentity(cuid, 'phone', normPhone); } catch {}
        }
        if (normLid && !store.findCuidByIdentity('wa_lid', normLid)) {
          try { store.bindIdentity(cuid, 'wa_lid', normLid); } catch {}
        }
      }

      if (normJid) upsertJidAlias(sid, normJid, cuid, normPhone);
      if (normLid && normLid !== normJid) upsertJidAlias(sid, normLid, cuid, normPhone);

      // Inbound from a live slot (even warming!) locks sticky route at ZERO cold-outreach quota cost
      let route = null;
      if (slot.lifecycleStage !== 'dead') {
        const existingActive = db.prepare("SELECT id FROM customer_wa_routes WHERE cuid = ? AND slot_id = ? AND status = 'active'").get(cuid, sid);
        if (!existingActive) {
          const hasPrimary = Boolean(db.prepare("SELECT 1 FROM customer_wa_routes WHERE cuid = ? AND brand_tag = ? AND status = 'active' AND is_primary = 1").get(cuid, slot.poolTag));
          route = lockRoute({
            cuid,
            slotId: sid,
            brandTag: slot.poolTag,
            phoneE164: normPhone,
            targetJid: normJid || normLid,
            isPrimary: !hasPrimary,
            consumeColdQuota: false,
            actorUserId: 'wa_inbound',
          });
        } else {
          route = store.hydrateRoute(db.prepare('SELECT * FROM customer_wa_routes WHERE id = ?').get(existingActive.id));
        }
      }

      const appended = store.appendMessage({
        cuid,
        channel: 'whatsapp',
        slotId: sid,
        externalMsgId,
        direction: 'in',
        bodyText,
        translatedText,
        media,
        status: 'received',
        sentAt: sentAt || isoNow(),
      });

      const customer = store.getCustomer(cuid);
      // GAP-WINDOW BLACKBOX ALERT: if unassigned (in public/rescue pool), flag urgent + notify supervisors & previous owner!
      if (!appended.duplicate && !customer.ownerUserId) {
        const noteText = slot.lifecycleStage === 'dead'
          ? `已报废通道(${slot.displayName || sid})解封回流新消息`
          : `客户经 ${slot.displayName || sid} 发来新 WA 消息`;
        db.prepare('UPDATE customers SET has_urgent_pool_activity = 1, urgent_activity_note = ?, updated_at = ? WHERE cuid = ?')
          .run(noteText, isoNow(), cuid);
        store.addNotification({
          userId: '__supervisors__',
          cuid,
          kind: 'gap_window_inbound',
          title: `公海客户 ${customer.name || customer.primaryPhone || cuid} 有新消息待认领`,
          body: `${noteText}：${cleanStr(bodyText, 120)}`,
          payload: { cuid, slotId: sid, previousOwnerUserId: customer.previousOwnerUserId },
        });
        if (customer.previousOwnerUserId) {
          store.addNotification({
            userId: customer.previousOwnerUserId,
            cuid,
            kind: 'gap_window_inbound',
            title: `原归属客户 ${customer.name || customer.primaryPhone || cuid} 在公海收到新消息`,
            body: `${noteText}：${cleanStr(bodyText, 120)}`,
            payload: { cuid, slotId: sid },
          });
        }
        for (const holderUid of sharedInboundAgents) {
          if (holderUid === customer.previousOwnerUserId) continue;
          store.addNotification({
            userId: holderUid,
            cuid,
            kind: 'gap_window_inbound',
            title: `共享通道新客 ${customer.name || customer.primaryPhone || cuid} 待认领`,
            body: `${noteText}：${cleanStr(bodyText, 120)}`,
            payload: { cuid, slotId: sid },
          });
        }
      } else if (!appended.duplicate && customer.ownerUserId) {
        // Increment unread count ONLY in current owner & active collaborators' Layer 2 prefs
        const perms = store.listPermissions(cuid);
        for (const p of perms) {
          if (p.canView) {
            const curPref = store.getUserCustomerPrefs(p.userId, cuid);
            store.setUserCustomerPrefs(p.userId, cuid, { unreadCount: curPref.unreadCount + 1 });
          }
        }
        if (slot.lifecycleStage === 'dead') {
          store.addNotification({
            userId: customer.ownerUserId,
            cuid,
            kind: 'retired_slot_inbound',
            title: `客户 ${customer.name || cuid} 在已报废旧号上发来消息`,
            body: `消息已自动归入客户时间线：${cleanStr(bodyText, 120)}`,
            payload: { cuid, slotId: sid },
          });
        }
      }

      return {
        cuid,
        createdCustomer,
        route,
        message: appended.message,
        duplicate: appended.duplicate,
        customer: store.getCustomer(cuid),
      };
    });
  }

  // ---- Ownership, Public/Rescue Pool Claim, Assign, Transfer & Collaboration ----
  function claimCustomer({ cuid, userId }) {
    const uid = cleanStr(userId, 80);
    if (!uid) throw problem('invalid-request');
    return transaction(() => {
      const c = store.getCustomer(cuid);
      if (!c) throw problem('not-found');
      if (c.ownerUserId) throw problem('already-assigned', { ownerUserId: c.ownerUserId });
      const ts = isoNow();
      db.prepare(`UPDATE customers SET
        owner_user_id = ?, pool_status = 'assigned',
        has_urgent_pool_activity = 0, urgent_activity_note = '',
        updated_at = ?
        WHERE cuid = ?`).run(uid, ts, cuid);
      store.grantPermission({ cuid, userId: uid, roleType: 'owner', grantedReason: `claimed_from_${c.poolStatus}`, grantedBy: uid });
      store.logAudit(uid, 'customer.claim', 'customer', cuid, { fromPool: c.poolStatus, previousOwner: c.previousOwnerUserId });
      return store.getCustomer(cuid);
    });
  }

  function assignCustomer({ cuid, targetUserId, actorUserId, reason = 'supervisor_assign' }) {
    const target = cleanStr(targetUserId, 80);
    const actor = cleanStr(actorUserId, 80);
    if (!target || !actor) throw problem('invalid-request');
    return transaction(() => {
      const c = store.getCustomer(cuid);
      if (!c) throw problem('not-found');
      const prevOwner = c.ownerUserId || c.previousOwnerUserId || null;
      const ts = isoNow();
      if (c.ownerUserId && c.ownerUserId !== target) {
        // Remove previous owner's ACL node; Layer 1 tier/tags/notes/messages remain 100% intact on cuid,
        // and previous owner's Layer 2 user_customer_prefs remains archived privately for them!
        db.prepare("DELETE FROM customer_permissions WHERE cuid = ? AND user_id = ? AND role_type = 'owner'").run(cuid, c.ownerUserId);
      }
      db.prepare(`UPDATE customers SET
        owner_user_id = ?, previous_owner_user_id = ?, pool_status = 'assigned',
        has_urgent_pool_activity = 0, urgent_activity_note = '',
        updated_at = ?
        WHERE cuid = ?`).run(target, prevOwner && prevOwner !== target ? prevOwner : c.previousOwnerUserId, ts, cuid);
      store.grantPermission({ cuid, userId: target, roleType: 'owner', grantedReason: cleanStr(reason, 120), grantedBy: actor });
      store.logAudit(actor, 'customer.assign', 'customer', cuid, { fromOwner: c.ownerUserId, toOwner: target, reason });
      if (target !== actor) {
        store.addNotification({
          userId: target,
          cuid,
          kind: 'ownership_transfer',
          title: `已分配客户 ${c.name || c.primaryPhone || cuid}${c.tier ? `（${c.tier}级）` : ''}`,
          body: `由 ${actor} 分配给你跟进，客户等级、公共标签与完整历史上下文已自动继承。`,
          payload: { cuid, fromOwner: c.ownerUserId, toOwner: target },
        });
      }
      return store.getCustomer(cuid);
    });
  }

  function transferOwnership({ cuid, fromUserId, toUserId, keepPreviousAsCollaborator = false, reason = 'owner_handover' }) {
    const fromUid = cleanStr(fromUserId, 80);
    const toUid = cleanStr(toUserId, 80);
    if (!fromUid || !toUid || fromUid === toUid) throw problem('invalid-request');
    return transaction(() => {
      const c = store.getCustomer(cuid);
      if (!c) throw problem('not-found');
      if (c.ownerUserId !== fromUid) throw problem('forbidden');
      const updated = assignCustomer({ cuid, targetUserId: toUid, actorUserId: fromUid, reason });
      if (keepPreviousAsCollaborator) {
        store.grantPermission({ cuid, userId: fromUid, roleType: 'collaborator', grantedReason: 'retained_after_transfer', grantedBy: fromUid });
      }
      return updated;
    });
  }

  function grantCollaborator({ cuid, userId, actorUserId, reason = 'cross_store_collaboration' }) {
    const uid = cleanStr(userId, 80);
    const actor = cleanStr(actorUserId, 80);
    if (!uid || !actor) throw problem('invalid-request');
    return transaction(() => {
      const c = store.getCustomer(cuid);
      if (!c) throw problem('not-found');
      if (c.ownerUserId === uid) return store.getPermission(cuid, uid);
      store.grantPermission({ cuid, userId: uid, roleType: 'collaborator', grantedReason: cleanStr(reason, 120), grantedBy: actor });
      store.logAudit(actor, 'customer.grant_collaborator', 'customer', cuid, { collaborator: uid, reason });
      return store.getPermission(cuid, uid);
    });
  }

  function canUserAccessCustomer(user, cuid, action = 'view') {
    if (!user || user.role === 'tech') return false;
    const c = store.getCustomer(cuid);
    if (!c) return false;
    const act = cleanStr(action || 'view', 24).toLowerCase();

    if (perms) {
      if (c.ownerUserId === user.username) {
        return perms.can(user, `crm.customer.own.${act}`);
      }
      const perm = store.getPermission(cuid, user.username);
      if (perm) {
        const flagOk = (act === 'view' && perm.canView)
          || (act === 'message' && perm.canMessage)
          || (act === 'followup' && perm.canFollowup)
          || (act === 'edit' && perm.canEdit);
        if (flagOk && perms.can(user, `crm.customer.collab.${act}`)) return true;
      }
      if (!c.ownerUserId && (act === 'view' || act === 'claim')) {
        if (perms.can(user, `crm.customer.pool.${act}`)) return true;
      }
      return perms.can(user, `crm.customer.all.${act}`);
    }

    if (user.role === 'admin' || user.role === 'supervisor') {
      // Supervisors/admins have full read visibility and assignment authority, never impersonate messaging
      if (act === 'message') return false;
      return true;
    }
    if (c.ownerUserId === user.username) return true;
    const perm = store.getPermission(cuid, user.username);
    if (perm) {
      if (act === 'view') return perm.canView;
      if (act === 'message') return perm.canMessage;
      if (act === 'followup') return perm.canFollowup;
      if (act === 'edit') return perm.canEdit;
    }
    // Agents can view & claim unassigned customers in public/rescue pool
    if (!c.ownerUserId && (act === 'view' || act === 'claim')) return true;
    return false;
  }

  return {
    getSlot,
    listSlots,
    registerSlot,
    updateSlotConfig,
    reportSlotConnectionState,
    computeRescuePriority,
    previewSlotRetirement,
    retireSlot,
    getActiveRoutes,
    getAllRoutes,
    selectColdOutreachSlot,
    resolveOutboundRoute,
    lockRoute,
    upsertJidAlias,
    ingestInboundWhatsApp,
    claimCustomer,
    assignCustomer,
    transferOwnership,
    grantCollaborator,
    canUserAccessCustomer,
  };
}

module.exports = {
  createCrmRouter,
  DEFAULT_LIMITS,
  hourBucket,
  dayBucket,
};
