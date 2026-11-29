// Shared timezone & follow-up due date parsing / Snooze suppression helpers.
// Used identically by the sub-site app (inlined by build-fidelity.cjs), the master page,
// the server overview aggregator (site-api.cjs), and unit tests.
const LC_PURE_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const LC_LOCAL_DT = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/;
const LC_WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];
const LC_WEEKDAY_IDX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const lcDtfCache = new Map();

function lcGetDtf(timeZone) {
  let fmt = lcDtfCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
      weekday: 'short',
    });
    lcDtfCache.set(timeZone, fmt);
  }
  return fmt;
}

function lcTzParts(ms, timeZone) {
  const parts = lcGetDtf(timeZone).formatToParts(new Date(ms));
  let year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0, weekday = 0;
  for (const p of parts) {
    if (p.type === 'year') year = Number(p.value);
    else if (p.type === 'month') month = Number(p.value);
    else if (p.type === 'day') day = Number(p.value);
    else if (p.type === 'hour') hour = Number(p.value) % 24;
    else if (p.type === 'minute') minute = Number(p.value);
    else if (p.type === 'second') second = Number(p.value);
    else if (p.type === 'weekday') weekday = LC_WEEKDAY_IDX[p.value] ?? 0;
  }
  return { year, month, day, hour, minute, second, weekday };
}

// UTC minus local offset in minutes at epoch `ms` for an IANA timezone (same sign as Date#getTimezoneOffset: -480 for UTC+8, +480 for PST, +420 for PDT).
function lcTzOffsetAt(ms, timeZone) {
  const p = lcTzParts(ms, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((ms - asUtc) / 60000);
}

// Converts a wall-clock time in an IANA timezone to exact UTC epoch milliseconds (two-pass DST safe).
function lcTzWallToUtcMs(year, month, day, hour, minute, second, msPart, timeZone) {
  const guess = Date.UTC(year, month - 1, day, hour, minute, second, msPart);
  const off1 = lcTzOffsetAt(guess, timeZone);
  let utc = guess + off1 * 60000;
  const off2 = lcTzOffsetAt(utc, timeZone);
  if (off2 !== off1) utc = guess + off2 * 60000;
  return utc;
}

function lcResolveTz(tz) {
  if (typeof tz === 'number' && Number.isFinite(tz)) return { kind: 'offset', offset: tz };
  if (typeof tz === 'string' && tz) return { kind: 'iana', zone: tz };
  if (tz === undefined && typeof globalThis !== 'undefined' && globalThis.WA_TZ && typeof globalThis.WA_TZ.zone === 'function') {
    const active = globalThis.WA_TZ.zone();
    if (active) return { kind: 'iana', zone: active };
  }
  return { kind: 'local' };
}

function lcPartsIn(ms, tz) {
  const r = lcResolveTz(tz);
  if (r.kind === 'iana') return lcTzParts(ms, r.zone);
  if (r.kind === 'offset') {
    const shifted = new Date(ms - r.offset * 60000);
    return {
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth() + 1,
      day: shifted.getUTCDate(),
      hour: shifted.getUTCHours(),
      minute: shifted.getUTCMinutes(),
      second: shifted.getUTCSeconds(),
      weekday: shifted.getUTCDay(),
    };
  }
  const d = new Date(ms);
  return {
    year: d.getFullYear(),
    month: d.getMonth() + 1,
    day: d.getDate(),
    hour: d.getHours(),
    minute: d.getMinutes(),
    second: d.getSeconds(),
    weekday: d.getDay(),
  };
}

function lcWallMs(year, month, day, hour, minute, second, msPart, tz) {
  const r = lcResolveTz(tz);
  if (r.kind === 'iana') return lcTzWallToUtcMs(year, month, day, hour, minute, second, msPart, r.zone);
  if (r.kind === 'offset') return Date.UTC(year, month - 1, day, hour, minute, second, msPart) + r.offset * 60000;
  return new Date(year, month - 1, day, hour, minute, second, msPart).getTime();
}

// Start of a task's active window: pure YYYY-MM-DD activates at 00:00:00.000 in the target timezone
// (active site timezone in browser, runtime local in Node when tz is omitted, or explicit IANA zone / UTC-minus-local offset);
// full timestamps activate at their exact millisecond.
function lcTaskStartMs(due, tz) {
  if (!due) return NaN;
  const m = LC_PURE_DATE.exec(String(due).trim());
  if (m) return lcWallMs(Number(m[1]), Number(m[2]), Number(m[3]), 0, 0, 0, 0, tz);
  return new Date(due).getTime();
}

// Overdue cutoff of a task: pure YYYY-MM-DD stays "due today" until 23:59:59.999 in the target timezone
// (never falsely overdue at UTC midnight); timestamps use their exact millisecond.
function lcTaskOverdueMs(due, tz) {
  if (!due) return NaN;
  const m = LC_PURE_DATE.exec(String(due).trim());
  if (m) return lcWallMs(Number(m[1]), Number(m[2]), Number(m[3]), 23, 59, 59, 999, tz);
  return new Date(due).getTime();
}

function lcTaskIsOverdue(due, now = Date.now(), tz) {
  const ms = lcTaskOverdueMs(due, tz);
  return Number.isFinite(ms) && now > ms;
}

function lcLocalDateStr(date = new Date(), tz) {
  const ms = date instanceof Date ? date.getTime() : Number(date);
  if (!Number.isFinite(ms)) return '';
  const p = lcPartsIn(ms, tz);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

function lcPrevDateStr(date = Date.now(), tz) {
  const ms = date instanceof Date ? date.getTime() : Number(date);
  if (!Number.isFinite(ms)) return '';
  const p = lcPartsIn(ms, tz);
  const prev = new Date(Date.UTC(p.year, p.month - 1, p.day - 1));
  return `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, '0')}-${String(prev.getUTCDate()).padStart(2, '0')}`;
}

function lcFormatClock(date = Date.now(), tz) {
  const ms = date instanceof Date ? date.getTime() : Number(date);
  if (!Number.isFinite(ms)) return '';
  const p = lcPartsIn(ms, tz);
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

function lcFormatDateTime(value, tz) {
  if (!value) return '—';
  const ms = value instanceof Date ? value.getTime() : (typeof value === 'number' ? value : Date.parse(value));
  if (!Number.isFinite(ms)) return String(value);
  const p = lcPartsIn(ms, tz);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

function lcFormatDateTimeInput(value, tz) {
  const ms = value ? (value instanceof Date ? value.getTime() : (typeof value === 'number' ? value : Date.parse(value))) : (Date.now() + 3600000);
  const safe = Number.isFinite(ms) ? ms : (Date.now() + 3600000);
  const p = lcPartsIn(safe, tz);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}T${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

// Parses a <input type="datetime-local"> value in the active timezone, or an ISO/timestamp string directly.
function lcParseDateTimeInput(value, tz) {
  const raw = String(value ?? '').trim();
  if (!raw) return NaN;
  const local = LC_LOCAL_DT.exec(raw);
  if (local) {
    return lcWallMs(Number(local[1]), Number(local[2]), Number(local[3]), Number(local[4]), Number(local[5]), Number(local[6] || 0), Number(String(local[7] || '0').padEnd(3, '0')), tz);
  }
  if (LC_PURE_DATE.test(raw)) return lcTaskStartMs(raw, tz);
  return Date.parse(raw);
}

function lcTaskIsToday(due, now = Date.now(), tz) {
  const start = lcTaskStartMs(due, tz);
  if (!Number.isFinite(start)) return false;
  return lcLocalDateStr(start, tz) === lcLocalDateStr(now, tz);
}

function lcTaskIsDue(due, now = Date.now(), tz) {
  return lcTaskIsOverdue(due, now, tz) || lcTaskIsToday(due, now, tz);
}

function lcSnoozeDate(kind, now = Date.now(), tz) {
  const p = lcPartsIn(now, tz);
  let delta = 0;
  if (kind === 'tomorrow') delta = 1;
  else if (kind === '3days') delta = 3;
  else if (kind === 'nextMonday') delta = p.weekday === 1 ? 7 : (8 - p.weekday) % 7;
  const target = new Date(Date.UTC(p.year, p.month - 1, p.day + delta));
  return `${target.getUTCFullYear()}-${String(target.getUTCMonth() + 1).padStart(2, '0')}-${String(target.getUTCDate()).padStart(2, '0')}`;
}

// A future follow-up task suppresses a customer from the immediate "待我回复" queue ONLY while
// the task has not reached its active day/time AND no newer inbound message arrived after scheduling.
function lcAwaitingTaskSuppressed(task, lastInboundAt, now = Date.now(), tz) {
  if (!task || task.done) return false;
  const startMs = lcTaskStartMs(task.due, tz);
  if (!Number.isFinite(startMs) || startMs <= now) return false;
  const scheduledAt = Number(task.scheduledAt) || 0;
  const inboundAt = Number(lastInboundAt) || 0;
  if (inboundAt > 0 && scheduledAt < inboundAt) return false;
  return scheduledAt > 0 || inboundAt === 0;
}

function lcShortDueLabel(due, now = Date.now(), tz) {
  const start = lcTaskStartMs(due, tz);
  if (!Number.isFinite(start)) return '未设置';
  const p = lcPartsIn(start, tz);
  const mm = String(p.month).padStart(2, '0');
  const dd = String(p.day).padStart(2, '0');
  const wk = LC_WEEKDAYS[p.weekday];
  if (lcTaskIsToday(due, now, tz)) return LC_PURE_DATE.test(String(due).trim()) ? '今天' : `今天 ${lcFormatClock(start, tz)}`;
  return `${mm}-${dd}（周${wk}）`;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    LC_PURE_DATE,
    lcTzParts,
    lcTzOffsetAt,
    lcTzWallToUtcMs,
    lcPartsIn,
    lcTaskStartMs,
    lcTaskOverdueMs,
    lcTaskIsOverdue,
    lcTaskIsToday,
    lcTaskIsDue,
    lcLocalDateStr,
    lcPrevDateStr,
    lcFormatClock,
    lcFormatDateTime,
    lcFormatDateTimeInput,
    lcParseDateTimeInput,
    lcSnoozeDate,
    lcAwaitingTaskSuppressed,
    lcShortDueLabel,
  };
}
