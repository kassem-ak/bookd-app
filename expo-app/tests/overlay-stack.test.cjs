// Run: node --test tests/overlay-stack.test.cjs
// Loads the real store, so these are the actions the screens call.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');

const STATE = join(__dirname, '../src/state');
/** Files under src/state are real; everything that talks to the server or draws is a stub. */
function load(remote = {}) {
  const cache = {};
  const read = (file) => {
    if (cache[file]) return cache[file];
    const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    });
    const exports = (cache[file] = {});
    new Function('exports', 'require', outputText)(exports, (id) => {
      if (id === 'react' || id === 'zustand') return require(id);
      const target = join(dirname(file), `${id}.ts`);
      if (id.startsWith('./') && target.startsWith(STATE)) return read(target);
      return new Proxy({}, {
        get: (_, name) => (name in remote ? remote[name] : name === 'EMPTY_COMMUNITY_DRAFT' ? {} : name === 'draftProblem' ? () => null : async () => null),
      });
    });
    return exports;
  };
  const { useStore, stillHere } = read(join(STATE, 'store.ts'));
  return { store: useStore, stillHere, s: useStore.getState };
}

const ids = (state) => [...state.stack.map((f) => f.overlay), ...(state.overlay ? [state.overlay] : [])];
const event = (id, communityId) => ({ id, communityId, title: id });

test('back returns to the screen before, and to who it was about', () => {
  const { s } = load();
  s().openOverlay('circle');
  s().openPerson('ana');
  s().openOverlay('communityProfile', { communityId: 'runners' });
  s().openPerson('bo');
  assert.deepEqual(ids(s()), ['circle', 'person', 'communityProfile', 'person']);
  assert.equal(s().openId, 'bo');
  s().closeOverlay();
  assert.equal(s().overlay, 'communityProfile');
  s().closeOverlay();
  assert.deepEqual([s().overlay, s().openId], ['person', 'ana']);
  s().closeOverlay();
  s().closeOverlay();
  assert.equal(s().overlay, null);
  s().closeOverlay();
  assert.equal(s().overlay, null, 'nothing left to close is not an error');
});

test('a double tap opens one screen, a different subject opens another', () => {
  const { s } = load();
  s().openPerson('ana');
  const { frameKey } = s();
  s().openPerson('ana');
  assert.deepEqual([ids(s()).length, s().frameKey], [1, frameKey]);
  s().openPerson('bo');
  assert.equal(ids(s()).length, 2);
  s().set('overlay', 'report');
  s().set('overlay', 'report');
  assert.deepEqual(ids(s()), ['person', 'person', 'report']);
});

test('opening the screen underneath goes back to it instead of stacking a copy', () => {
  const { s } = load();
  s().openPerson('ana');
  s().openChat('chat-1');
  s().openPerson('ana');
  assert.deepEqual(ids(s()), ['person']);
});

test('a success screen takes the place of the form', () => {
  const { s } = load();
  s().openPerson('ana');
  s().openBooking();
  s().goToBookings();
  assert.deepEqual(ids(s()), ['person', 'bookings']);
  s().closeOverlay();
  assert.deepEqual([s().overlay, s().openId], ['person', 'ana']);
  // Started from My bookings, it goes back to that one rather than adding a second.
  s().set('overlay', null);
  s().openBookings();
  s().openPackBooking('ana');
  s().goToBookings();
  assert.deepEqual(ids(s()), ['bookings']);
});

test('screens about something deleted close, whatever is under them stays', () => {
  const { s, store } = load();
  store.setState({ remoteEvents: [event('e1', 'runners')] });
  s().openOverlay('myCommunities');
  s().openOverlay('communityProfile', { communityId: 'runners' });
  s().openEvent('e1');
  assert.equal(s().communityId, 'runners');
  s().openOverlay('manageEvent');
  s().forgetEvent('e1');
  assert.deepEqual(ids(s()), ['myCommunities', 'communityProfile']);
  s().openOverlay('editCommunity');
  s().forgetCommunity('runners');
  assert.deepEqual(ids(s()), ['myCommunities']);
});

test('an event brings its own community along', () => {
  const { s, store } = load();
  store.setState({ remoteEvents: [event('e1', 'runners')], communityId: 'boxing' });
  s().openEvent('e1');
  assert.equal(s().communityId, 'runners');
});

test('a late answer moves nobody who has left', async () => {
  let answer;
  const { s, store } = load({
    createEvent: () => new Promise((done) => { answer = done; }),
    createCommunity: () => new Promise((done) => { answer = done; }),
  });
  store.setState({ communityRoles: { runners: 'ADMIN' }, communityId: 'runners' });
  s().openOverlay('communityProfile');
  s().openCreateEvent();
  store.setState({ newTitle: 'Run', newLoc: 'Corniche' });
  const sent = s().submitEvent();
  s().closeOverlay();
  s().openPerson('ana');
  answer({ id: 'e9', title: 'Run', community_id: 'runners' });
  await sent;
  assert.deepEqual([s().overlay, s().openId, s().evtCreated], ['person', 'ana', false]);
  assert.equal(s().customEvents.length, 1);
});

test('one write finishing leaves another one busy', async () => {
  let answer;
  const { s, store } = load({ createEvent: () => new Promise((done) => { answer = done; }) });
  store.setState({ communityRoles: { runners: 'ADMIN' }, newSport: 'runners', newTitle: 'Run', newLoc: 'Corniche' });
  const sent = s().submitEvent();
  store.setState({ writeBusy: 'booking' });
  answer({ id: 'e9', title: 'Run', community_id: 'runners' });
  await sent;
  assert.equal(s().writeBusy, 'booking');
});

test('a restored stack keeps its subjects and ignores what is not a frame', () => {
  const { s, store } = load();
  const { reviveFrames, fromFrames } = (() => {
    const exports = {};
    new Function('exports', ts.transpileModule(readFileSync(join(STATE, 'overlayStack.ts'), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText)(exports);
    return exports;
  })();
  const saved = JSON.parse(JSON.stringify([
    { key: 4, overlay: 'person', openId: 'ana' }, null, 'x', { openId: 'no overlay' },
    { key: 9, overlay: 'conversation', chatId: 'chat-1', openId: 7 },
  ]));
  store.setState(fromFrames(reviveFrames(saved)));
  assert.deepEqual(ids(s()), ['person', 'conversation']);
  assert.deepEqual([s().chatId, s().openId], ['chat-1', '']);
  s().closeOverlay();
  assert.equal(s().openId, 'ana');
  assert.equal(reviveFrames({}).length, 0);
});

test('a person read by id is found afterwards, and is not listed', async () => {
  const { s } = load({ fetchPerson: async (id) => { if (id === 'down') throw new Error('offline'); return id === 'gone' ? null : { id, name: 'Ana', isCoach: false }; } });
  assert.equal(s().personById('ana'), undefined);
  await s().lookUpPerson('ana');
  assert.equal(s().personById('ana').name, 'Ana');
  assert.equal(s().people().length, 0);
  await s().lookUpPerson('gone');
  assert.equal(s().lookups.gone, 'missing');
  await s().lookUpPerson('down');
  assert.equal(s().lookups.down, 'failed');
});

test('signing out leaves nothing of the account but the theme', () => {
  const { s, store } = load();
  s().openPerson('ana');
  store.setState({ isDark: false, authUid: 'u1', discSearch: 'boxing', cart: { a: 1 }, newTitle: 'Run', visited: [{ id: 'x' }] });
  s().resetAccount();
  assert.equal(s().isDark, false);
  assert.deepEqual([s().overlay, s().authUid, s().discSearch, s().newTitle], [null, null, '', '']);
  assert.deepEqual([s().cart, s().visited, s().stack], [{}, [], []]);
});
