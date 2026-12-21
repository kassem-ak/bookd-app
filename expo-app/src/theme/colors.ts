// Semantic color model ported from the prototype's CSS :root (dark) and
// [data-theme="light"] variable sets. Names mirror the design tokens.

export interface Colors {
  isDark: boolean;
  bg: string;
  nav: string;
  surface: string;
  surface2: string;
  line: string;
  line2: string;
  txt: string;
  strong: string;
  soft: string;
  txt2: string;
  txt3: string;
  mono: string;
  mapBg: string;
  grid: string;
  accent: string; // text/link/price accent — darkens in light theme
  volt: string; // brand volt — #C6F24E dark, #A2C900 light (per BOOK'D SVG)
  amber: string;
  amberText: string;
  danger: string;
  avatarBg: string;
  ink: string; // button-on-volt text — constant
  ph: string; // `--ph` — image placeholder fill
  cyan: string; // second onboarding gradient blob
  scrim: string; // sheet/modal backdrop
}

export const dark: Colors = {
  isDark: true,
  bg: '#0D0E11',
  nav: '#101216',
  surface: '#16181D',
  surface2: '#1C1F26',
  line: 'rgba(255,255,255,0.07)',
  line2: 'rgba(255,255,255,0.05)',
  txt: '#F2F3F5',
  strong: '#E7E9EC',
  soft: '#C5CAD2',
  txt2: '#9BA1AC',
  txt3: '#818895',
  mono: '#3A3F47',
  mapBg: '#0A0B0D',
  grid: 'rgba(255,255,255,0.035)',
  accent: '#C6F24E',
  volt: '#C6F24E',
  amber: '#F2C84B',
  amberText: '#F2C84B',
  danger: '#F06A56',
  avatarBg: '#262B33',
  ink: '#0D0E11',
  ph: 'rgba(255,255,255,0.04)',
  cyan: '#4EBEF2',
  scrim: 'rgba(0,0,0,0.55)',
};

export const light: Colors = {
  isDark: false,
  bg: '#F4F5F7',
  nav: '#FFFFFF',
  surface: '#FFFFFF',
  surface2: '#EBEDF1',
  line: 'rgba(0,0,0,0.09)',
  line2: 'rgba(0,0,0,0.06)',
  txt: '#15171C',
  strong: '#22252B',
  soft: '#3F454D',
  txt2: '#5A616B',
  txt3: '#626872',
  mono: '#AEB4BE',
  mapBg: '#E6E8ED',
  grid: 'rgba(0,0,0,0.05)',
  accent: '#4A6E00',
  volt: '#A2C900',
  amber: '#F2C84B',
  amberText: '#7A5C00',
  danger: '#B02F1C',
  avatarBg: '#D9DDE4',
  ink: '#0D0E11',
  ph: 'rgba(0,0,0,0.05)',
  cyan: '#176A94',
  scrim: 'rgba(0,0,0,0.55)',
};

// Alpha helper for tints (volt/amber/danger backgrounds).
export function alpha(hex: string, a: number): string {
  const h = hex.replace('#', '');
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return `rgba(${r},${g},${b},${a})`;
}

// The loading screen's own surface, from the BOOKD loader handoff.
//
// Its own token set rather than the app palette's, because the tile it frames
// is near-black: the dark loader sits on #1A1F24 precisely so the tile still
// reads against it, which the app's own #0D0E11 background would not do.
//
// Lime never appears as text or a thin stroke on the light surface -- the
// contrast is not there -- so the light theme's accent letter is ink.
export const loader = {
  dark: {
    bg: '#1A1F24',
    word: '#F4F0E6',
    wordAccent: '#C8FF3D',
    track: '#2A2521',
    bar: '#C8FF3D',
    meta: '#9BA1AC',
  },
  light: {
    bg: '#F7F8F5',
    word: '#0B0E11',
    wordAccent: '#0B0E11',
    track: '#DCE0DA',
    bar: '#36454F',
    meta: '#5E6A72',
  },
} as const;
