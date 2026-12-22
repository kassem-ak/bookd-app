import React, { useEffect, useRef, useState } from 'react';
import { AppState, Platform, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { BrandMark, Button, VoltButton } from '../components/ui';
import { column } from '../components/shell';
import { biometricEnabled, biometricLabel, unlockWithBiometrics } from '../lib/biometric';
import { signOutUser } from '../lib/session';
import { errorMessage } from '../state/store';
import { columnWidth, useTheme } from '../theme';

// The lock in front of a session that is already on this device.
//
// It asks as soon as it appears -- the person opened the app to use it, and a
// screen that waits for a tap before asking is a tap for nothing. If they
// cancel, it stays and offers the prompt again.
//
// "Sign in another way" signs out. That is the way past a face the phone no
// longer recognises, and it is not a bypass: getting back in needs the password
// or the provider sign-in, which is exactly what the lock stands in for.

/** Long enough to answer a message or copy an address, short enough that a
 *  phone handed over later is locked. */
const AWAY_MS = 60 * 1000;

/** Locks again when the app comes back after a while away. */
export function useLockWhenAway(authUid: string | null, lock: () => void) {
  const latest = useRef(lock);
  latest.current = lock;
  useEffect(() => {
    if (Platform.OS === 'web' || !authUid) return;
    let left: number | null = null;
    const sub = AppState.addEventListener('change', (state) => {
      // Not 'inactive': the unlock prompt itself causes that one.
      if (state === 'background') left = Date.now();
      if (state !== 'active' || left === null) return;
      const away = Date.now() - left;
      left = null;
      if (away < AWAY_MS) return;
      void biometricEnabled(authUid).then((on) => { if (on) latest.current(); });
    });
    return () => sub.remove();
  }, [authUid]);
}

export function BiometricLock({ onUnlocked }: { onUnlocked: () => void }) {
  const { c, t } = useTheme();
  const insets = useSafeAreaInsets();
  const [label, setLabel] = useState('biometrics');
  const [asking, setAsking] = useState(false);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const ask = async () => {
    setAsking(true);
    setFailed(false);
    const ok = await unlockWithBiometrics();
    setAsking(false);
    if (ok) onUnlocked();
    else setFailed(true);
  };
  // Once, when the lock appears. The account loads behind it, and asking again
  // each time something arrived cancelled the prompt that was already up.
  useEffect(() => {
    void biometricLabel().then(setLabel);
    void ask();
  }, []);
  const signOut = () => void signOutUser().catch((e) => setError(errorMessage(e)));

  return (
    <View style={{
      flex: 1, backgroundColor: c.bg, alignItems: 'center', justifyContent: 'center',
      padding: 28, paddingTop: insets.top + 28, paddingBottom: insets.bottom + 28, gap: 14,
    }}>
      <BrandMark size={44} />
      <Text accessibilityRole="header" style={[t.overlayTitle, { color: c.txt, textAlign: 'center', marginTop: 6 }]}>
        BOOK’D is locked
      </Text>
      <Text style={[t.bodySm, { color: c.txt2, textAlign: 'center' }]}>
        {failed
          ? `That did not unlock it. Try ${label} again, or sign in another way.`
          : `Use ${label} to open your account.`}
      </Text>
      {error && <Text accessibilityRole="alert" style={[t.bodySm, { color: c.danger, textAlign: 'center' }]}>{error}</Text>}
      <View style={[column(columnWidth.form), { gap: 10, marginTop: 10 }]}>
        <VoltButton
          icon="unlock"
          label={`Unlock with ${label}`}
          busy={asking}
          busyLabel="Waiting…"
          onPress={() => void ask()}
        />
        <Button label="Sign in another way" icon="log-out" full onPress={signOut} />
      </View>
    </View>
  );
}
