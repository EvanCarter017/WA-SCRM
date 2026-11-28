const test = require('node:test');
const assert = require('node:assert/strict');
const {
  lcTaskStartMs,
  lcTaskOverdueMs,
  lcTaskIsOverdue,
  lcTaskIsToday,
  lcTaskIsDue,
  lcLocalDateStr,
  lcSnoozeDate,
  lcAwaitingTaskSuppressed,
} = require('./task-dates.cjs');

test('pure YYYY-MM-DD dates use local midnight activation and local 23:59:59.999 overdue cutoff (never UTC midnight)', () => {
  const localMorning = new Date(2026, 10, 30, 9, 30, 0, 0).getTime();
  const localEnd = new Date(2026, 10, 30, 23, 59, 59, 999).getTime();
  const nextMinute = new Date(2026, 11, 1, 0, 0, 1, 0).getTime();
  const prevEvening = new Date(2026, 10, 29, 22, 0, 0, 0).getTime();

  assert.equal(lcTaskStartMs('2026-11-30'), new Date(2026, 10, 30, 0, 0, 0, 0).getTime());
  assert.equal(lcTaskOverdueMs('2026-11-30'), localEnd);
  assert.equal(lcTaskIsToday('2026-11-30', localMorning), true);
  assert.equal(lcTaskIsOverdue('2026-11-30', localMorning), false, 'must not be overdue at 09:30 local');
  assert.equal(lcTaskIsOverdue('2026-11-30', localEnd), false, 'must still be due today at 23:59:59.999 local');
  assert.equal(lcTaskIsDue('2026-11-30', localMorning), true);
  assert.equal(lcTaskIsOverdue('2026-11-30', nextMinute), true, 'becomes overdue after local midnight');
  assert.equal(lcTaskIsDue('2026-11-30', prevEvening), false, 'future day is not due yet');
});

test('datetime timestamps use exact millisecond overdue boundary', () => {
  const target = new Date(2026, 10, 30, 14, 30, 0, 0);
  const due = target.toISOString();
  assert.equal(lcTaskIsOverdue(due, target.getTime() - 1000), false);
  assert.equal(lcTaskIsOverdue(due, target.getTime() + 1000), true);
  assert.equal(lcTaskIsToday(due, target.getTime() - 3600000), true);
});

test('lcSnoozeDate calculates tomorrow, +3 days, and next Monday (Monday jumps +7 days)', () => {
  const friday = new Date(2026, 10, 27, 15, 0, 0, 0).getTime(); // Fri Nov 27, 2026
  assert.equal(lcSnoozeDate('tomorrow', friday), '2026-11-28');
  assert.equal(lcSnoozeDate('3days', friday), '2026-11-30');
  assert.equal(lcSnoozeDate('nextMonday', friday), '2026-11-30');

  const monday = new Date(2026, 10, 30, 10, 0, 0, 0).getTime(); // Mon Nov 30, 2026
  assert.equal(lcSnoozeDate('nextMonday', monday), '2026-12-07');
  assert.equal(lcLocalDateStr(new Date(monday)), '2026-11-30');
});

test('Snooze suppresses awaiting-reply while future, breaks immediately on early customer reply, and activates at due day 00:00', () => {
  const fridayNoon = new Date(2026, 10, 27, 12, 0, 0, 0).getTime();
  const fridayMsg = new Date(2026, 10, 27, 11, 50, 0, 0).getTime();
  const saturdayReply = new Date(2026, 10, 28, 10, 0, 0, 0).getTime();
  const mondayStart = new Date(2026, 10, 30, 0, 1, 0, 0).getTime();

  const task = { id: 't1', due: '2026-11-30', scheduledAt: fridayNoon, done: false };
  assert.equal(lcAwaitingTaskSuppressed(task, fridayMsg, fridayNoon + 60000), true, 'suppressed right after scheduling');
  assert.equal(lcAwaitingTaskSuppressed(task, saturdayReply, saturdayReply + 1000), false, 'early reply on Saturday breaks suppression immediately');
  assert.equal(lcAwaitingTaskSuppressed(task, fridayMsg, mondayStart), false, 'due day 00:00 ends suppression automatically');
  assert.equal(lcAwaitingTaskSuppressed({ ...task, done: true }, fridayMsg, fridayNoon + 60000), false, 'done task never suppresses');
});
