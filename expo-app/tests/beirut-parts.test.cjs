// Run: node tests/beirut-parts.test.cjs
// Manage event shows a dated event's Beirut day and time and saves them back.
// The two conversions must undo each other, summer and winter, or saving an
// untouched event would move it.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const ts = require('typescript');

const code = ts.transpileModule(readFileSync(join(__dirname, '../src/lib/calendarGrid.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const g = {};
runInNewContext(code, { exports: g, Date, Number, String, Math, Array });

test('beirutParts undoes beirutInstant', () => {
  for (const [date, time] of [['2026-07-14', '6:30 PM'], ['2026-01-03', '8:00 AM'], ['2026-12-31', '12:00 PM'], ['2026-03-10', '12:30 AM']]) {
    assert.deepEqual({ ...g.beirutParts(g.beirutInstant(date, time)) }, { date, time });
  }
});

test('a summer evening in Beirut is UTC+3', () => {
  assert.deepEqual({ ...g.beirutParts('2026-07-14T21:30:00.000Z') }, { date: '2026-07-15', time: '12:30 AM' });
  assert.equal(g.beirutParts('nonsense'), null);
});
