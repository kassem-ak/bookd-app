import { useEffect, useState } from 'react';
import { BackHandler, Linking, Platform } from 'react-native';
import { keep, take } from '../lib/kept';
import { Link, LinkKind, linkQuery, readLink } from '../lib/links';
import { Frame, framesOf, fromFrames, reviveFrames, subjectOf } from '../state/overlayStack';
import { useStore } from '../state/store';
import { goBack, onSheetsChanged, openSheets } from './back';

// The browser's history, kept in step with the screens.
//
// One entry per level: a tab other than the first, each full screen, each open
// sheet. Back then closes one level, through the same `goBack` the Android
// button uses, and each entry remembers the screens that were open so a refresh
// puts them back. Ids only -- nothing anybody wrote goes in there.

type Entry = { d: number; uid: string | null; tab: string; frames: Frame[] };

const KIND: Record<string, LinkKind> = { person: 'person', community: 'community', communityProfile: 'community', event: 'event' };

function depth() {
  const s = useStore.getState();
  const away = s.authUid && s.modules.length > 0 && s.tab !== s.modules[0] ? 1 : 0;
  return away + framesOf(s).length + openSheets();
}

/** The address of what is on top. People, communities and events have one that
 *  can be shared; everything else is private to whoever is looking at it. */
function address() {
  const s = useStore.getState();
  const key = subjectOf(s.overlay);
  const query = s.overlay && KIND[s.overlay] && key ? linkQuery(KIND[s.overlay], s[key]) : '';
  return `${window.location.pathname}${query}`;
}

export function startHistory(): () => void {
  const { history } = window;
  let at: number = (history.state as Entry | null)?.d ?? 0;
  let written = '';
  // A jump of our own is under way; its popstate is not somebody pressing Back.
  let jumping: ReturnType<typeof setTimeout> | null = null;
  let due: ReturnType<typeof setTimeout> | null = null;

  const entry = (d: number): Entry => {
    const s = useStore.getState();
    return { d, uid: s.authUid, tab: s.tab, frames: framesOf(s) };
  };
  const landed = () => {
    if (jumping) clearTimeout(jumping);
    jumping = null;
    at = (history.state as Entry | null)?.d ?? 0;
    sync();
  };
  function sync() {
    due = null;
    if (jumping) return;
    const want = depth();
    if (want < at) {
      // No popstate comes if the browser has nowhere to go.
      jumping = setTimeout(landed, 500);
      history.go(want - at);
      return;
    }
    while (at < want) { at += 1; history.pushState(entry(at), ''); written = ''; }
    const now = entry(at);
    const text = JSON.stringify(now) + address();
    // Browsers limit how often this may be called, and typing changes the store.
    if (text !== written) { written = text; history.replaceState(now, '', address()); }
  }
  const schedule = () => { due ??= setTimeout(sync, 30); };

  const onPop = () => {
    if (jumping) { landed(); return; }
    const entered = history.state as Entry | null;
    const to = entered?.d ?? 0;
    written = '';
    if (to < at) {
      const levels = at - to;
      at = to;
      for (let i = 0; i < levels; i += 1) if (!goBack()) break;
    } else if (entered && to > at) {
      at = to;
      restoreEntry(entered);
    }
    // A screen may have refused to close: its entry is then put back.
    schedule();
  };

  window.addEventListener('popstate', onPop);
  const stopWatching = useStore.subscribe(schedule);
  onSheetsChanged(schedule);
  schedule();
  return () => {
    window.removeEventListener('popstate', onPop);
    stopWatching();
    onSheetsChanged(() => {});
    if (due) clearTimeout(due);
    if (jumping) clearTimeout(jumping);
  };
}

function restoreEntry(entry: Entry): boolean {
  if (!entry.uid || entry.uid !== useStore.getState().authUid) return false;
  useStore.setState({ ...fromFrames(reviveFrames(entry.frames)), leaving: null, tab: String(entry.tab) });
  return true;
}

/** After a refresh: the screens this page had open, if it is still the same
 *  account. Anybody else's are not theirs to see. */
export function restorePlace() {
  if (Platform.OS !== 'web') return;
  const entry = window.history.state as Entry | null;
  // The address is then where they already are, not a link they followed.
  if (entry?.frames && restoreEntry(entry)) keep('link', null);
}

/** Open what a link is about, if this account can reach it. */
function openLink({ kind, id }: Link) {
  const s = useStore.getState();
  if (kind === 'person') { s.openOverlay('person', { openId: id }); return; }
  if (!s.modules.includes('community')) return;
  // The lists both are looked up in are loaded by this tab.
  s.set('tab', 'community');
  if (kind === 'community') s.openOverlay('communityProfile', { communityId: id });
  else s.openEvent(id);
}

/** Back, on a phone and in a browser. `ready` once it is known who is signed in
 *  and which tabs they have: before that the depth cannot be counted. `shut`
 *  while something stands in front of the app -- the lock -- and back must not
 *  close screens nobody can see. */
export function useBack(ready: boolean, shut: boolean) {
  const [started, setStarted] = useState(false);
  if (ready && !started) setStarted(true);
  useEffect(() => {
    if (Platform.OS !== 'android' || shut) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', goBack);
    return () => sub.remove();
  }, [shut]);
  useEffect(() => {
    if (Platform.OS === 'web' && started) return startHistory();
  }, [started]);
}

/** Links to a person, community or event. Kept until `ready`, so one that was
 *  followed signed out still opens after signing in. `onUrl` gets every
 *  address first: our emails use links too. */
export function useLinks(ready: boolean, onUrl: (url: string) => void) {
  const [followed, setFollowed] = useState(0);
  useEffect(() => {
    const arrive = (url: string | null) => {
      if (!url) return;
      onUrl(url);
      const link = readLink(url);
      if (!link) return;
      keep('link', linkQuery(link.kind, link.id));
      setFollowed((n) => n + 1);
    };
    if (Platform.OS === 'web') { arrive(window.location.href); return; }
    void Linking.getInitialURL().then(arrive);
    const sub = Linking.addEventListener('url', (event) => arrive(event.url));
    return () => sub.remove();
  }, []);
  useEffect(() => {
    if (!ready) return;
    const link = readLink(take('link'));
    if (link) { openLink(link); return; }
    // Screens put back by a refresh need the lists their subject is in, and the
    // Community tab is what loads those.
    const s = useStore.getState();
    const needsLists = framesOf(s).some((frame) => ['communityId', 'eventId'].includes(subjectOf(frame.overlay) ?? ''));
    if (needsLists && !s.loaded.events && s.modules.includes('community')) s.set('tab', 'community');
  }, [ready, followed]);
}
