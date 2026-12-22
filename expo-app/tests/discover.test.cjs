// Run: node --test tests/discover.test.cjs
// What Discover lists, in what order, and how far away it says people are.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const ts = require('typescript');

function compile(file, requireFn) {
  const filename = join(__dirname, '../src/lib', file);
  const code = ts.transpileModule(readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const exports = {};
  runInNewContext(code, { exports, require: requireFn, Math, Number, String, Map, Promise }, { filename });
  return exports;
}

function load() {
  const stored = new Map();
  const storage = {
    getItem: async (k) => stored.get(k) ?? null,
    setItem: async (k, v) => { stored.set(k, v); },
  };
  const geo = compile('geo.ts', () => ({}));
  const lib = compile('discover.ts', (name) => (name === './geo' ? geo : { __esModule: true, default: storage }));
  return { ...lib, stored };
}

const person = (id, extra = {}) => ({ id, name: id, sport: 'Boxing', tags: [], rating: 4, price: 0, isCoach: true, ...extra });
const HERE = { latitude: -33.87, longitude: 151.21 };
// About 0.0090 degrees of latitude is 1 km.
const north = (km) => ({ latitude: HERE.latitude + km * 0.009, longitude: HERE.longitude });

test('the sport filter matches whole names across everything they do', () => {
  const { matchesSport } = load();
  const coach = person('a', { sport: 'Boxing', teaches: ['Boxing', 'Yoga'] });
  assert.equal(matchesSport(coach, 'yoga'), true);
  assert.equal(matchesSport(coach, 'All'), true);
  assert.equal(matchesSport(person('b', { sport: 'Football' }), 'Ball'), false);
  assert.equal(matchesSport(person('c', { tags: ['Running'] }), 'Running'), true);
});

test('price sorts coaches with no rate last, not first', () => {
  const { discoverEntries } = load();
  const people = [person('ask'), person('cheap', { price: 20 }), person('dear', { price: 90 })];
  const { shown } = discoverEntries(people, new Map(), null, 12, 'price');
  assert.deepEqual(shown.map((e) => e.person.id), ['cheap', 'dear', 'ask']);
});

test('distance is known only for people who share, and the radius never hides anyone silently', () => {
  const { discoverEntries } = load();
  const people = [person('far'), person('unknown'), person('near')];
  const points = new Map([['far', north(30)], ['near', north(3)]]);
  const { shown, hidden } = discoverEntries(people, points, HERE, 12, 'distance');
  assert.deepEqual(shown.map((e) => e.person.id), ['near', 'unknown']);
  assert.equal(hidden, 1);
  assert.equal(shown[1].distanceKm, null);
});

test('without a position the radius leaves everybody in', () => {
  const { discoverEntries } = load();
  const points = new Map([['far', north(30)]]);
  const { shown, hidden } = discoverEntries([person('far'), person('b')], points, null, 12, 'distance');
  assert.equal(shown.length, 2);
  assert.equal(hidden, 0);
});

test('distances read as rounded, and only when known', () => {
  const { distanceLabel } = load();
  assert.equal(distanceLabel(null), null);
  assert.equal(distanceLabel(0.4), 'Under 1 km away');
  assert.equal(distanceLabel(4.3), '~4 km away');
});

test('the radius is kept between visits, and nonsense is ignored', async () => {
  const { loadRadius, saveRadius, stored } = load();
  assert.equal(await loadRadius(), null);
  saveRadius(25);
  await Promise.resolve();
  assert.equal(await loadRadius(), 25);
  stored.set('bookd.discover.radiusKm', '0');
  assert.equal(await loadRadius(), null);
});
