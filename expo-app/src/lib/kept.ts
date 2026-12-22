import { Platform } from 'react-native';

// A few short strings that have to outlive a trip away from the page: signing
// in with a provider leaves the site and comes back to a fresh copy of it. In a
// browser that is sessionStorage -- this tab, until it closes. A phone never
// leaves the app, so there memory is enough.

const memory = new Map<string, string>();
const storage = () => {
  if (Platform.OS !== 'web') return null;
  // Throws when the browser blocks storage.
  try { return window.sessionStorage; } catch { return null; }
};
const name = (key: string) => `bookd.${key}`;

export function keep(key: string, value: string | null) {
  if (value) memory.set(key, value); else memory.delete(key);
  try {
    if (value) storage()?.setItem(name(key), value); else storage()?.removeItem(name(key));
  } catch { /* memory still has it */ }
}

export const kept = (key: string): string | null => memory.get(key) ?? storage()?.getItem(name(key)) ?? null;

/** Read it and forget it. */
export function take(key: string): string | null {
  const value = kept(key);
  keep(key, null);
  return value;
}
