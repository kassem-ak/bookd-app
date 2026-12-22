// Run: node --test tests/browser-back.test.cjs
// The browser's history beside the real store, with a stand-in browser.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join, relative } = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');

const SRC = join(__dirname, '../src');
const REAL = ['navigation/history', 'navigation/back', 'state/store', 'state/overlayStack', 'lib/links', 'lib/kept'];

/** A tab: entries survive a refresh, and go() answers later, as a browser's does. */
function browser() {
  const entries = [{ state: null, url: '/' }];
  let at = 0;
  let onPop = null;
  const move = (by) => {
    if (!entries[at + by]) return;
    at += by;
    setTimeout(() => onPop?.(), 1);
  };
  return {
    window: {
      location: { pathname: '/' },
      addEventListener: (_type, fn) => { onPop = fn; },
      removeEventListener: () => { onPop = null; },
      sessionStorage: { setItem() {}, getItem: () => null, removeItem() {} },
      history: {
        get state() { return entries[at].state; },
        pushState(state) { entries.splice(at + 1); entries.push({ state: JSON.parse(JSON.stringify(state)), url: entries[at].url }); at += 1; },
        replaceState(state, _title, url) { entries[at] = { state: JSON.parse(JSON.stringify(state)), url }; },
        go: move,
      },
    },
    back: () => move(-1),
    forward: () => move(1),
    here: () => ({ at, url: entries[at].url }),
  };
}

function openPage(tab) {
  const cache = {};
  const read = (name) => {
    if (cache[name]) return cache[name];
    const { outputText } = ts.transpileModule(readFileSync(join(SRC, `${name}.ts`), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    });
    const exports = (cache[name] = {});
    new Function('exports', 'require', 'window', outputText)(exports, (id) => {
      if (id === 'react' || id === 'zustand') return require(id);
      if (id === 'react-native') return { Platform: { OS: 'web' } };
      const target = relative(SRC, join(SRC, name, '..', id)).replaceAll('\\', '/');
      if (REAL.includes(target)) return read(target);
      return new Proxy({}, { get: (_, key) => (key === 'EMPTY_COMMUNITY_DRAFT' ? {} : async () => null) });
    }, tab.window);
    return exports;
  };
  const store = read('state/store').useStore;
  const history = read('navigation/history');
  return { s: store.getState, signIn: (uid) => store.setState({ authUid: uid, modules: ['discover', 'community'] }), ...history };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 80));

test('browser Back closes one screen at a time, and a shared address shows on top', async () => {
  const tab = browser();
  const page = openPage(tab);
  page.signIn('me');
  const stop = page.startHistory();
  await settle();
  page.s().openOverlay('circle');
  page.s().openPerson('ana');
  await settle();
  assert.deepEqual(tab.here(), { at: 2, url: '/?p=ana' });
  tab.back();
  await settle();
  assert.equal(page.s().overlay, 'circle');
  tab.back();
  await settle();
  assert.deepEqual([page.s().overlay, tab.here().at], [null, 0]);
  tab.forward();
  await settle();
  assert.equal(page.s().overlay, 'circle', 'Forward opens it again');
  stop();
});

test('the chevron takes the browser back with it, so no Back press does nothing', async () => {
  const tab = browser();
  const page = openPage(tab);
  page.signIn('me');
  const stop = page.startHistory();
  page.s().openOverlay('circle');
  page.s().openPerson('ana');
  await settle();
  page.s().closeOverlay();
  await settle();
  assert.deepEqual([page.s().overlay, tab.here().at], ['circle', 1]);
  stop();
});

test('a refresh puts the screens back, for the same account only', async () => {
  const tab = browser();
  const first = openPage(tab);
  first.signIn('me');
  const stop = first.startHistory();
  first.s().openOverlay('circle');
  first.s().openPerson('ana');
  await settle();
  stop();

  const again = openPage(tab);
  again.signIn('me');
  again.restorePlace();
  assert.deepEqual([again.s().overlay, again.s().openId, again.s().stack.map((f) => f.overlay)], ['person', 'ana', ['circle']]);

  const other = openPage(tab);
  other.signIn('somebody-else');
  other.restorePlace();
  assert.equal(other.s().overlay, null);
});
