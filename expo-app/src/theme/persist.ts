import AsyncStorage from '@react-native-async-storage/async-storage';
import { useStore } from '../state/store';

// Light or dark is a choice about this device, so it is kept on the device and
// survives signing out. Dark until somebody chooses otherwise.

const KEY = 'bookd.theme';

/** Read the saved theme into the store, then save every change to it. Wait for
 *  this before drawing, or a light theme flashes dark on every start. */
export async function restoreTheme(): Promise<void> {
  try {
    const saved = await AsyncStorage.getItem(KEY);
    if (saved) useStore.setState({ isDark: saved !== 'light' });
  } catch { /* unreadable storage: the default */ }
  useStore.subscribe((now, before) => {
    if (now.isDark !== before.isDark) void AsyncStorage.setItem(KEY, now.isDark ? 'dark' : 'light').catch(() => {});
  });
}
