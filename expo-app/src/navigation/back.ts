import { useContext, useEffect, useRef } from 'react';
import { FrameContext, useStore } from '../state/store';

// What "back" closes, whichever way it was asked for: the Android button, the
// browser's, or the chevron in a header. One answer, so they cannot disagree.

type Handler = { frame: number; run: () => void };
/** Sheets and dialogs on screen, newest last. They sit above every screen. */
const sheets: Handler[] = [];
/** What the header of each screen does when you press its chevron. */
const headers: Handler[] = [];

let changed = () => {};
/** The browser history keeps one entry per open sheet, so it has to know. */
export const onSheetsChanged = (listener: () => void) => { changed = listener; };
export const openSheets = () => sheets.length + (useStore.getState().sheet ? 1 : 0);

function useHandler(list: Handler[], active: boolean, run: () => void) {
  const { key: frame } = useContext(FrameContext);
  const latest = useRef(run);
  latest.current = run;
  useEffect(() => {
    if (!active) return;
    const handler = { frame, run: () => latest.current() };
    list.push(handler);
    if (list === sheets) changed();
    return () => {
      list.splice(list.indexOf(handler), 1);
      if (list === sheets) changed();
    };
  }, [list, active, frame]);
}

/** Back closes this sheet while it is open. */
export const useBackCloses = (open: boolean, close: () => void) => useHandler(sheets, open, close);
/** Back does what this screen's chevron does: a screen that is saving, or has
 *  unsaved text, gets to say so. */
export const useBackPresses = (chevron: () => void) => useHandler(headers, true, chevron);

/** Go back one level. False when there is nothing left to close. */
export function goBack(): boolean {
  const sheet = sheets[sheets.length - 1];
  if (sheet) { sheet.run(); return true; }
  const s = useStore.getState();
  if (s.sheet) { s.closeSheet(); return true; }
  const header = headers.filter((handler) => handler.frame === s.frameKey).pop();
  if (header) { header.run(); return true; }
  if (s.overlay) { s.closeOverlay(); return true; }
  if (s.authUid && s.modules.length && s.tab !== s.modules[0]) { s.set('tab', s.modules[0]); return true; }
  return false;
}
