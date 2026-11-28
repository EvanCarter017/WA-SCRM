// Shared follow-up due date parsing and Snooze suppression helpers.
// Used identically by the sub-site app (inlined by build-fidelity.cjs), the master page,
// the server overview aggregator (site-api.cjs), and unit tests.
const LC_PURE_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const LC_WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

// Start of a task's active window in local time: pure YYYY-MM-DD activates at local 00:00:00.000;
// full timestamps activate at their exact millisecond.
function lcTaskStartMs(due) {
  if (!due) return NaN;
  const m = LC_PURE_DATE.exec(String(due).trim());
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0).getTime();
  return new Date(due).getTime();
}

// Overdue cutoff of a task in local time: pure YYYY-MM-DD stays "due today" until local 23:59:59.999
// (never falsely overdue at UTC midnight / 08:00 local); timestamps use their exact millisecond.
function lcTaskOverdueMs(due) {
  if (!due) return NaN;
  const m = LC_PURE_DATE.exec(String(due).trim());
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59, 999).getTime();
  return new Date(due).getTime();
}

function lcTaskIsOverdue(due, now = Date.now()) {
  const ms = lcTaskOverdueMs(due);
  return Number.isFinite(ms) && now > ms;
}

function lcTaskIsToday(due, now = Date.now()) {
  const start = lcTaskStartMs(due);
  if (!Number.isFinite(start)) return false;
  const d = new Date(now), s = new Date(start);
  return s.getFullYear() === d.getFullYear() && s.getMonth() === d.getMonth() && s.getDate() === d.getDate();
}

function lcTaskIsDue(due, now = Date.now()) {
  return lcTaskIsOverdue(due, now) || lcTaskIsToday(due, now);
}

function lcLocalDateStr(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function lcSnoozeDate(kind, now = Date.now()) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  if (kind === 'tomorrow') d.setDate(d.getDate() + 1);
  else if (kind === '3days') d.setDate(d.getDate() + 3);
  else if (kind === 'nextMonday') {
    const day = d.getDay();
    const delta = day === 1 ? 7 : (8 - day) % 7;
    d.setDate(d.getDate() + delta);
  }
  return lcLocalDateStr(d);
}

// A future follow-up task suppresses a customer from the immediate "待我回复" queue ONLY while
// the task has not reached its active day/time AND no newer inbound message arrived after scheduling.
function lcAwaitingTaskSuppressed(task, lastInboundAt, now = Date.now()) {
  if (!task || task.done) return false;
  const startMs = lcTaskStartMs(task.due);
  if (!Number.isFinite(startMs) || startMs <= now) return false;
  const scheduledAt = Number(task.scheduledAt) || 0;
  const inboundAt = Number(lastInboundAt) || 0;
  if (inboundAt > 0 && scheduledAt < inboundAt) return false;
  return scheduledAt > 0 || inboundAt === 0;
}

function lcShortDueLabel(due, now = Date.now()) {
  const start = lcTaskStartMs(due);
  if (!Number.isFinite(start)) return '未设置';
  const d = new Date(start);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const wk = LC_WEEKDAYS[d.getDay()];
  if (lcTaskIsToday(due, now)) return LC_PURE_DATE.test(String(due).trim()) ? '今天' : `今天 ${d.toTimeString().slice(0, 5)}`;
  return `${mm}-${dd}（周${wk}）`;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    LC_PURE_DATE,
    lcTaskStartMs,
    lcTaskOverdueMs,
    lcTaskIsOverdue,
    lcTaskIsToday,
    lcTaskIsDue,
    lcLocalDateStr,
    lcSnoozeDate,
    lcAwaitingTaskSuppressed,
    lcShortDueLabel,
  };
}
