const test = require('node:test');
const assert = require('node:assert/strict');
const {
  lcTzOffsetAt,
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

test('explicit tzOffsetMinutes aligns day boundary and overdue across UTC vs UTC+8 (00:00-07:59 Beijing)', () => {
  // 2026-11-28T18:00:00Z == 2026-11-29 02:00 Beijing (UTC+8, tzOffset = -480)
  const utcEvening = Date.UTC(2026, 10, 28, 18, 0, 0, 0);
  assert.equal(lcLocalDateStr(utcEvening, -480), '2026-11-29');
  assert.equal(lcLocalDateStr(utcEvening, 0), '2026-11-28');

  // In Beijing (UTC+8), 2026-11-28 is already overdue and 2026-11-29 is today (not overdue).
  assert.equal(lcTaskIsOverdue('2026-11-28', utcEvening, -480), true);
  assert.equal(lcTaskIsToday('2026-11-29', utcEvening, -480), true);
  assert.equal(lcTaskIsOverdue('2026-11-29', utcEvening, -480), false);

  // In UTC (tzOffset = 0), 2026-11-28 is still today (not overdue) and 2026-11-29 is tomorrow.
  assert.equal(lcTaskIsOverdue('2026-11-28', utcEvening, 0), false);
  assert.equal(lcTaskIsToday('2026-11-28', utcEvening, 0), true);
  assert.equal(lcTaskIsDue('2026-11-29', utcEvening, 0), false);

  // Snooze task for 2026-11-29 stops suppressing at 2026-11-28T16:00:00Z (Beijing 00:00), not UTC 00:00.
  const task = { id: 't_tz', due: '2026-11-29', scheduledAt: Date.UTC(2026, 10, 27, 10, 0, 0), done: false };
  assert.equal(lcAwaitingTaskSuppressed(task, Date.UTC(2026, 10, 27, 9, 0, 0), utcEvening, -480), false);
  assert.equal(lcAwaitingTaskSuppressed(task, Date.UTC(2026, 10, 27, 9, 0, 0), utcEvening, 0), true);
});

test('IANA timezones (all 6 switchable regions) handle cross-day formatting, Snooze, overdue and DST accurately', () => {
  // 2026-11-29T19:00:00Z == Beijing UTC+8 (03:00+1d) | LA UTC-8 (11:00) | Denver UTC-7 (12:00) | Chicago UTC-6 (13:00) | NY UTC-5 (14:00) | Puerto Rico UTC-4 (15:00)
  const winterInstant = Date.UTC(2026, 10, 29, 19, 0, 0, 0);
  assert.equal(lcTzOffsetAt(winterInstant, 'Asia/Shanghai'), -480);
  assert.equal(lcTzOffsetAt(winterInstant, 'America/Los_Angeles'), 480);
  assert.equal(lcTzOffsetAt(winterInstant, 'America/Denver'), 420);
  assert.equal(lcTzOffsetAt(winterInstant, 'America/Chicago'), 360);
  assert.equal(lcTzOffsetAt(winterInstant, 'America/New_York'), 300);
  assert.equal(lcTzOffsetAt(winterInstant, 'America/Puerto_Rico'), 240);

  // Summer DST check: 2026-07-15T19:00:00Z == LA UTC-7 | Denver UTC-6 | Chicago UTC-5 | NY UTC-4 | Puerto Rico UTC-4 (no DST)
  const summerInstant = Date.UTC(2026, 6, 15, 19, 0, 0, 0);
  assert.equal(lcTzOffsetAt(summerInstant, 'America/Los_Angeles'), 420);
  assert.equal(lcTzOffsetAt(summerInstant, 'America/Denver'), 360);
  assert.equal(lcTzOffsetAt(summerInstant, 'America/Chicago'), 300);
  assert.equal(lcTzOffsetAt(summerInstant, 'America/New_York'), 240);
  assert.equal(lcTzOffsetAt(summerInstant, 'America/Puerto_Rico'), 240);
  assert.equal(lcFormatClock(summerInstant, 'America/Los_Angeles'), '12:00');
  assert.equal(lcFormatClock(summerInstant, 'America/Denver'), '13:00');
  assert.equal(lcFormatClock(summerInstant, 'America/Chicago'), '14:00');
  assert.equal(lcFormatClock(summerInstant, 'America/New_York'), '15:00');
  assert.equal(lcFormatClock(summerInstant, 'America/Puerto_Rico'), '15:00');

  // Same instant formats to different dates & clocks across the 3 zones
  assert.equal(lcFormatDateTime(winterInstant, 'Asia/Shanghai'), '2026-11-30 03:00');
  assert.equal(lcFormatDateTime(winterInstant, 'America/Los_Angeles'), '2026-11-29 11:00');
  assert.equal(lcFormatDateTime(winterInstant, 'America/New_York'), '2026-11-29 14:00');
  assert.equal(lcPrevDateStr(winterInstant, 'Asia/Shanghai'), '2026-11-29');
  assert.equal(lcPrevDateStr(winterInstant, 'America/Los_Angeles'), '2026-11-28');

  // Snooze buttons reflect the active timezone's weekday (Monday in Beijing vs Sunday in US West)
  assert.equal(lcSnoozeDate('tomorrow', winterInstant, 'Asia/Shanghai'), '2026-12-01');
  assert.equal(lcSnoozeDate('nextMonday', winterInstant, 'Asia/Shanghai'), '2026-12-07');
  assert.equal(lcSnoozeDate('tomorrow', winterInstant, 'America/Los_Angeles'), '2026-11-30');
  assert.equal(lcSnoozeDate('nextMonday', winterInstant, 'America/Los_Angeles'), '2026-11-30');

  // Overdue / due-today boundaries follow the selected timezone
  assert.equal(lcTaskIsOverdue('2026-11-29', winterInstant, 'Asia/Shanghai'), true);
  assert.equal(lcTaskIsOverdue('2026-11-29', winterInstant, 'America/Los_Angeles'), false);
  assert.equal(lcTaskIsToday('2026-11-29', winterInstant, 'America/Los_Angeles'), true);
  assert.equal(lcShortDueLabel('2026-11-29', winterInstant, 'America/Los_Angeles'), '今天');
  assert.equal(lcShortDueLabel('2026-11-29', winterInstant, 'Asia/Shanghai'), '11-29（周日）');

  // datetime-local format & parse round-trip in both winter and summer DST
  for (const [instant, tz] of [
    [winterInstant, 'Asia/Shanghai'],
    [winterInstant, 'America/Los_Angeles'],
    [winterInstant, 'America/New_York'],
    [summerInstant, 'America/Los_Angeles'],
    [summerInstant, 'America/New_York'],
  ]) {
    const inputVal = lcFormatDateTimeInput(instant, tz);
    assert.equal(lcParseDateTimeInput(inputVal, tz), instant, `round-trip failed for ${tz} (${inputVal})`);
  }

  // Omitting tz picks up globalThis.WA_TZ.zone() automatically (browser runtime behavior)
  const prevTz = globalThis.WA_TZ;
  try {
    globalThis.WA_TZ = { zone: () => 'America/New_York' };
    assert.equal(lcFormatClock(winterInstant), '14:00');
    assert.equal(lcLocalDateStr(winterInstant), '2026-11-29');
    assert.equal(lcSnoozeDate('tomorrow', winterInstant), '2026-11-30');
    globalThis.WA_TZ = { zone: () => 'Asia/Shanghai' };
    assert.equal(lcFormatClock(winterInstant), '03:00');
    assert.equal(lcLocalDateStr(winterInstant), '2026-11-30');
    assert.equal(lcSnoozeDate('tomorrow', winterInstant), '2026-12-01');
  } finally {
    if (prevTz === undefined) delete globalThis.WA_TZ;
    else globalThis.WA_TZ = prevTz;
  }
});
