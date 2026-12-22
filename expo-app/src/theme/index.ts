import { useStore } from '../state/store';
import { dark, light } from './colors';
import { type as typeScale } from './typography';

// ---- Shape tokens (handoff v2 "Shape & spacing") ----
export const radii = {
  card: 20,
  input: 16, // inputs & filter rows
  button: 15, // primary CTA
  avatar: 17, // avatar tiles
  sheet: 24, // bottom-sheet top corners
  pill: 999, // chips & segmented
} as const;

// ---- Avatar tile sizes (handoff v2) ----
export const avatarSize = {
  list: 58,
  storeHero: 64,
  venue: 66,
} as const;

// ---- Spacing ----
export const spacing = {
  screen: 18,
  card: 15,
  listGap: 12,
} as const;

/** How wide a page gets on a desktop window: forms, sheets and full screens
 *  read as a phone column, the tabs' lists may be a little wider. */
export const columnWidth = { form: 480, list: 720 } as const;

// ---- Motion durations ----
// Leaving is faster than arriving: the person has already decided.
export const motion = {
  overlayIn: 220, // slide up 14px + fade
  overlayOut: 160, // slide down 8px + fade
  sheetIn: 280, // bottom sheet slide up + scrim fade
  sheetOut: 200,
  bannerIn: 180,
  bannerOut: 120,
  fab: 250, // scroll-aware FAB: translateY 28 + fade
  toggle: 160, // the thumb of a switch or segmented control
  reduced: 120, // Reduce Motion: a plain fade, nothing travels
  fabTravel: 28,
  overlayTravel: 14,
  overlayDrop: 8,
} as const;

export function useTheme() {
  const isDark = useStore((s) => s.isDark);
  return { c: isDark ? dark : light, t: typeScale, isDark };
}

export { dark, light, alpha } from './colors';
export type { Colors } from './colors';
export { type, fonts } from './typography';
