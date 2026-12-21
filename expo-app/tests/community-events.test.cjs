// Run: node --test tests/community-events.test.cjs
// Events, notifications and chats: the pure parts.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const ts = require('typescript');

function load(file, stubs) {
  const exports = {};
  const code = ts.transpileModule(readFileSync(join(__dirname, '../src', file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  runInNewContext(code, {
    exports,
    require: (id) => {
      if (id in stubs) return stubs[id];
      throw new Error(`Unexpected import: ${id}`);
    },
    Date, Math, Set, Map, Promise, encodeURIComponent,
  });
  return exports;
}

const calendar = load('lib/calendarGrid.ts', {});
const events = load('lib/events.ts', {
  './avatars': {}, './availability': { cleanNote: (s) => s }, './calendarGrid': calendar,
  './bookings': {}, './socialLinks': { websiteProblem: () => null }, './schema': new Proxy({}, { get: () => () => false }), './supabase': { supabase: {} },
});
const notifications = load('lib/notifications.ts', {
  './chat': {}, './supabase': { supabase: {} }, '../state/models': {}, '../state/store': {},
});
const chat = load('lib/chat.ts', {
  '../state/models': {}, './gwin': {}, './avatars': {}, './chatMedia': {}, './session': {}, './supabase': { supabase: {} },
});

test('an event draft names what is missing, in order', () => {
  const now = Date.parse('2027-01-10T10:00:00Z');
  const draft = { ...events.EMPTY_EVENT_DRAFT, date: '2027-01-12', time: '6:30 PM' };
  assert.equal(events.draftProblem('', 'Park', draft, now), 'Add a title');
  assert.equal(events.draftProblem('Run', 'Park', { ...draft, date: '' }, now), 'Choose a day');
  assert.equal(events.draftProblem('Run', 'Park', { ...draft, date: '2027-01-09' }, now), 'Choose a time that has not passed');
  assert.equal(events.draftProblem('Run', '', draft, now), 'Add a place');
  assert.equal(events.draftProblem('Run', 'Park', draft, now), null);
  const online = { ...draft, mode: 'online' };
  assert.equal(events.draftProblem('Run', '', online, now), 'Say which platform');
  assert.equal(events.draftProblem('Run', '', { ...online, platform: 'Zoom' }, now), null);
  assert.equal(events.draftProblem('Run', '', { ...online, platform: 'Zoom', link: 'zoom.us/j/1' }, now), 'The join link has to start with https://');
});

test('Google Maps opens by place id when there is one', () => {
  assert.equal(events.mapsUrl('Cafe', 'ChIJ1', 'Hamra'), 'https://www.google.com/maps/search/?api=1&query=Cafe%2C%20Hamra&query_place_id=ChIJ1');
  assert.equal(events.mapsUrl('Corniche'), 'https://www.google.com/maps/search/?api=1&query=Corniche');
});

test('a new picture goes after the last, even after one was removed', () => {
  assert.equal(events.nextPosition([]), 0);
  assert.equal(events.nextPosition([{ position: 0 }, { position: 2 }]), 3);
});

test('a notification opens the page it is about', () => {
  const at = notifications.notificationScreen;
  assert.deepEqual({ ...at('system', { kind: 'event', id: 'e1' }) }, { overlay: 'event', id: 'e1' });
  assert.deepEqual({ ...at('system', { kind: 'community', id: 'run-club' }) }, { overlay: 'communityProfile', id: 'run-club' });
  assert.deepEqual({ ...at('system', { kind: 'community_chat', id: 'run-club' }) }, { overlay: 'communityChat', id: 'run-club' });
  assert.deepEqual({ ...at('system', { kind: 'community_requests', id: 'run-club' }) }, { overlay: 'editCommunity', id: 'run-club' });
  // Older message rows carry only the conversation.
  assert.deepEqual({ ...at('message', { conversation_id: 'c1' }) }, { overlay: 'conversation', id: 'c1' });
  assert.deepEqual({ ...at('booking', null) }, { overlay: 'bookings' });
  assert.equal(at('system', null), null);
  assert.equal(at('system', { kind: 'event' }), null);
});

test('a poll merges by id and keeps a send it has not caught', () => {
  const m = (id, createdAt) => ({ id, createdAt });
  const shown = [m('a', '1'), m('b', '2'), m('local', '9')];
  const page = [m('b', '2'), m('c', '3')];
  assert.deepEqual([...chat.mergeMessages(shown, page)].map((x) => x.id), ['b', 'c', 'local']);
  assert.deepEqual([...chat.mergeMessages(null, page)].map((x) => x.id), ['b', 'c']);
});

test('explicit words match whole words only', () => {
  const src = readFileSync(join(__dirname, '../src/state/store.ts'), 'utf8');
  const lines = src.split('\n').filter((l) => /^const EXPLICIT|^export const isExplicit/.test(l)).join('\n');
  const out = {};
  runInNewContext(ts.transpileModule(lines.replace('export const', 'out.isExplicit ='), {}).outputText, { out, RegExp });
  assert.equal(out.isExplicit('Essex unisex run'), false);
  assert.equal(out.isExplicit('Sussex Sexton'), false);
  assert.equal(out.isExplicit('nude yoga'), true);
  assert.equal(out.isExplicit('NSFW!'), true);
});
