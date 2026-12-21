// Run: node --test tests/theme-and-links.test.cjs
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const ts = require('typescript');

function load(file, dependencies) {
  const code = ts.transpileModule(readFileSync(join(__dirname, '..', file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const exports = {};
  runInNewContext(code, { exports, encodeURIComponent, require: (id) => dependencies[id] });
  return exports;
}

/** One start of the app: a fresh store over whatever the device has saved. */
async function start(disk) {
  let state = { isDark: true };
  const watchers = [];
  const useStore = {
    setState(next) { const before = state; state = { ...state, ...next }; watchers.forEach((fn) => fn(state, before)); },
    subscribe: (fn) => { watchers.push(fn); },
  };
  const storage = {
    getItem: async (key) => { if (disk.broken) throw new Error('unreadable'); return disk[key] ?? null; },
    setItem: async (key, value) => { disk[key] = value; },
  };
  await load('src/theme/persist.ts', {
    '@react-native-async-storage/async-storage': { __esModule: true, default: storage },
    '../state/store': { useStore },
  }).restoreTheme();
  return { isDark: () => state.isDark, choose: (isDark) => useStore.setState({ isDark }) };
}

test('a chosen theme is there at the next start', async () => {
  const disk = {};
  const first = await start(disk);
  assert.equal(first.isDark(), true, 'dark until somebody chooses');
  first.choose(false);
  const second = await start(disk);
  assert.equal(second.isDark(), false);
  second.choose(true);
  assert.equal((await start(disk)).isDark(), true);
});

test('storage that cannot be read still starts the app', async () => {
  assert.equal((await start({ broken: true })).isDark(), true);
});

const links = load('src/lib/links.ts', { 'react-native': { Platform: { OS: 'ios' }, Share: {} } });

test('a shared link leads back to what was shared', () => {
  for (const [kind, id] of [['person', 'a1b2-c3'], ['community', 'run_club'], ['event', '42']]) {
    const url = links.shareLink(kind, id);
    assert.match(url, /^https:\/\/www\.app-bookd\.com\/\?/);
    assert.deepEqual({ ...links.readLink(url) }, { kind, id });
    assert.deepEqual({ ...links.readLink(`bookd://${links.linkQuery(kind, id)}`) }, { kind, id });
  }
});

test('an address that is not one of ours opens nothing', () => {
  for (const url of [null, '', 'https://www.app-bookd.com/', 'bookd://auth-callback?code=abc', '?p=', '?p=a"b', '?p=%3Cscript%3E', `?p=${'x'.repeat(81)}`]) {
    assert.equal(links.readLink(url), null, String(url));
  }
});
