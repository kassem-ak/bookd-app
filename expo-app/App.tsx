// One weight at a time, and only the ones typography.ts uses: each is a file
// somebody on a phone connection waits for.
import { Archivo_800ExtraBold } from '@expo-google-fonts/archivo/800ExtraBold';
import { HankenGrotesk_400Regular } from '@expo-google-fonts/hanken-grotesk/400Regular';
import { HankenGrotesk_600SemiBold } from '@expo-google-fonts/hanken-grotesk/600SemiBold';
import { HankenGrotesk_700Bold } from '@expo-google-fonts/hanken-grotesk/700Bold';
import { useFonts } from 'expo-font';
import { StatusBar } from 'expo-status-bar';
import React, { useEffect, useState } from 'react';
import { Platform, View } from 'react-native';
import { SafeAreaProvider, initialWindowMetrics } from 'react-native-safe-area-context';
import { BookdLoader } from './src/components/BookdLoader';
import { ErrorBoundary } from './src/components/ErrorBoundary';
import { useReduceMotion } from './src/components/shell';
import { track } from './src/lib/analytics';
import { Root } from './src/navigation/Root';
import { useStore } from './src/state/store';
import { dark, light } from './src/theme/colors';
import { restoreTheme } from './src/theme/persist';

// Module initialization runs once per launch, before fonts or auth settle.
track('app_open');
const themeRestored = restoreTheme();

export default function App() {
  const [loaded, fontError] = useFonts({
    Archivo_800ExtraBold,
    HankenGrotesk_400Regular,
    HankenGrotesk_600SemiBold,
    HankenGrotesk_700Bold,
  });
  const isDark = useStore((s) => s.isDark);
  const restoring = useStore((s) => s.restoring);
  const reduce = useReduceMotion();
  // Nothing is drawn until the saved theme is known, so a light one does not
  // start dark. It is a read from the device: a few milliseconds.
  const [themed, setThemed] = useState(false);
  useEffect(() => { void themeRestored.then(() => setThemed(true)); }, []);
  const bg = (isDark ? dark : light).bg;

  // Wait for the Google Fonts before the first layout. On the New
  // Architecture, Android measures text with whatever font is registered at
  // measure time and caches that width; painting the real (wider) face
  // afterwards clips the last character off short labels. The wait is
  // bounded so a font failure degrades to the system face instead of
  // hanging on a blank screen.
  const [fontWaitOver, setFontWaitOver] = useState(false);
  useEffect(() => {
    const id = setTimeout(() => setFontWaitOver(true), 3000);
    return () => clearTimeout(id);
  }, []);
  const ready = loaded || Boolean(fontError) || fontWaitOver;

  // The loader is held for its own assembly even when the app beats it there.
  // Without the floor a warm start flashes a third of an animation, which
  // reads as a glitch rather than as a brand. Not on the web, where it would be
  // a wait on every refresh, and not for somebody who asked for less movement.
  const [floorPassed, setFloorPassed] = useState(false);
  useEffect(() => {
    const id = setTimeout(() => setFloorPassed(true), 1500);
    return () => clearTimeout(id);
  }, []);
  // Kept mounted through the 250ms fade, then dropped: `ready` alone would cut
  // the loader mid-fade.
  const [loaderGone, setLoaderGone] = useState(false);
  const floored = Platform.OS === 'web' || reduce || floorPassed;
  if (!themed) return null;

  return (
    <SafeAreaProvider initialMetrics={initialWindowMetrics}>
      <StatusBar style={isDark ? 'light' : 'dark'} />
      {/* A render throw used to unmount the whole tree to a blank screen with
          no way back. ErrorBanner only covers store writes, not rendering. */}
      <ErrorBoundary isDark={isDark}>
        {/* Root mounts under the loader rather than after it, so the app is
            doing its first render while the assembly plays instead of starting
            it the moment the loader leaves. */}
        {ready ? <Root /> : <View style={{ flex: 1, backgroundColor: bg }} />}
        {!loaderGone && (
          <BookdLoader
            theme={isDark ? 'dark' : 'light'}
            // Until it is known whether somebody is signed in, there is no
            // right page to show.
            done={ready && !restoring && floored}
            onExited={() => setLoaderGone(true)}
          />
        )}
      </ErrorBoundary>
    </SafeAreaProvider>
  );
}
