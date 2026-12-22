// Run: node tests/booking-days.test.cjs
// The picker must agree with create_booking_for_coach, which checks
// coach_availability on `extract(isodow from slot) - 1` (0=Mon..6=Sun). A
// picker that offers a day the server refuses is a booking that fails on
// Confirm, after the user has chosen everything.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const ts = require('typescript');

function loadModule(path, require) {
  const code = ts.transpileModule(readFileSync(join(__dirname, path), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  runInNewContext(code, { exports, require, Date, Math, String, Number, Array }, {});
  return exports;
}

function load() {
  const filename = join(__dirname, '../src/overlays/BookingOverlay.tsx');
  const code = ts.transpileModule(readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
  }).outputText;
  const exports = {};
  const stub = new Proxy({}, { get: () => () => null });
  const grid = loadModule('../src/lib/calendarGrid.ts', () => stub);
  runInNewContext(code, {
    exports, React: null, Date, Math, String, Number, Array, Intl, console,
    require: (id) => (id === '../lib/calendarGrid'
      ? grid
      : id === '../state/store'
        ? { useStore: stub, SCHED_TIMES: ['6:30 AM', '8:00 AM', '5:30 PM', '7:00 PM'], bookingDayLabel: String }
        : stub),
  }, { filename });
  // A session takes an hour and hours are stored as half-hour starts, so a
  // start is only offered when the next half-hour is offered too. These cases
  // are about days, so each listed start gets its next half-hour added.
  const next = (label) => {
    const [, h, m, ap] = label.match(/^(\d{1,2}):(\d{2}) (AM|PM)$/);
    const at = ((Number(h) % 12) + (ap === 'PM' ? 12 : 0)) * 60 + Number(m) + 30;
    const hour = Math.floor(at / 60) % 24;
    return `${hour % 12 || 12}:${String(at % 60).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
  };
  const bookableDays = exports.bookableDays;
  exports.bookableDays = (week, ...rest) => bookableDays(week && Object.fromEntries(
    Object.entries(week).map(([day, slots]) => [day, [...new Set([...slots, ...slots.map(next)])]])), ...rest);
  return exports;
}

const grid = loadModule('../src/lib/calendarGrid.ts', () => ({}));
const picker = load();
// The module runs in a vm realm, so its arrays fail deepStrictEqual against
// ours on prototype identity alone. Round-trip into this realm first.
const bookableDays = (week, now, taken) => JSON.parse(JSON.stringify(picker.bookableDays(week, now, [], taken)));
// 2026-09-21 is a Monday. isodow 1, so coach_availability.weekday 0.
const MONDAY_NOON = new Date(2026, 8, 21, 12, 0, 0);

test('a Monday-only coach is offered on Mondays and nothing else', () => {
  const days = bookableDays({ 0: ['5:30 PM'] }, MONDAY_NOON);
  assert.ok(days.length >= 4, 'four weeks should contain four Mondays');
  for (const day of days) {
    assert.equal(new Date(`${day.date}T00:00:00`).getDay(), 1, `${day.date} is not a Monday`);
    assert.deepEqual(day.slots, ['5:30 PM']);
  }
});

test('Sunday maps to weekday 6, not 0', () => {
  const days = bookableDays({ 6: ['8:00 AM'] }, MONDAY_NOON);
  assert.ok(days.length > 0);
  for (const day of days) assert.equal(new Date(`${day.date}T00:00:00`).getDay(), 0);
});

test('a coach with no hours set offers nothing, as the server refuses them', () => {
  assert.deepEqual(bookableDays(null, MONDAY_NOON), []);
});

// BK-1: the screen used to pass the whole { week, notes } answer, which offered
// no day at all.
test('the week from the availability answer is what gets offered', () => {
  const answer = { week: { 0: ['5:30 PM'], 2: ['8:00 AM'] }, notes: {} };
  const days = bookableDays(answer.week, MONDAY_NOON);
  assert.ok(days.length >= 8);
});

test('a time within the hour of a taken one is not offered', () => {
  const week = { 0: ['5:00 PM', '5:30 PM', '6:00 PM', '6:30 PM'] };
  const taken = [Date.parse(grid.beirutInstant('2026-09-28', '5:30 PM'))];
  const monday = bookableDays(week, MONDAY_NOON, taken).find((day) => day.date === '2026-09-28');
  assert.deepEqual(monday.slots, ['6:30 PM'], '5:00 to 6:00 overlap the 5:30 session');
});

test("today keeps only slots that have not passed", () => {
  const days = bookableDays({ 0: ['6:30 AM', '8:00 AM', '5:30 PM'] }, MONDAY_NOON);
  assert.equal(days[0].date, '2026-09-21');
  assert.deepEqual(days[0].slots, ['5:30 PM'], 'morning slots are in the past at noon');
});

test('a day whose slots have all passed is dropped, not shown empty', () => {
  const evening = new Date(2026, 8, 21, 23, 30, 0);
  const days = bookableDays({ 0: ['8:00 AM'] }, evening);
  assert.notEqual(days[0].date, '2026-09-21');
});

test('slots come back in time order regardless of row order', () => {
  const days = bookableDays({ 0: ['7:00 PM', '6:30 AM', '5:30 PM'] }, MONDAY_NOON);
  assert.deepEqual(days[0].slots, ['5:30 PM', '7:00 PM'], 'sorted, and the past 6:30 AM dropped');
});

test('a coach with an empty schedule for every day offers nothing', () => {
  assert.deepEqual(bookableDays({}, MONDAY_NOON), []);
});

test('a Beirut slot is the same instant on any phone, summer and winter', () => {
  assert.equal(grid.beirutInstant('2026-07-01', '5:30 PM'), '2026-07-01T14:30:00.000Z');
  assert.equal(grid.beirutInstant('2026-12-01', '5:30 PM'), '2026-12-01T15:30:00.000Z');
  assert.equal(grid.beirutInstant('2026-03-29', '12:30 PM'), '2026-03-29T09:30:00.000Z', 'last Sunday of March is summer time');
  assert.equal(grid.beirutInstant('2026-10-25', '12:30 PM'), '2026-10-25T10:30:00.000Z', 'last Sunday of October is winter time');
});

test('a date key maps to the schedule weekday, Monday 0 to Sunday 6', () => {
  assert.equal(grid.weekdayOf('2026-09-21'), 0);
  assert.equal(grid.weekdayOf('2026-09-27'), 6);
  assert.equal(grid.weekdayOf('2026-03-29'), 6);
});
