import React, { useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { column, KeyboardSafe } from '../components/shell';
import { BrandMark, Button, Field, SectionHeading, VoltButton } from '../components/ui';
import { updatePassword } from '../lib/session';
import { errorMessage } from '../state/store';
import { columnWidth, useTheme } from '../theme';

// Where the link in a "reset your password" email ends up. The link has already
// signed them in, so without this screen they would land in the app and never
// be asked for the new password they came to set.
export function NewPassword({ onDone }: { onDone: () => void }) {
  const { c, t } = useTheme();
  const insets = useSafeAreaInsets();
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const label = password.length < 8 ? 'Use at least 8 characters'
    : password !== again ? 'Type it the same twice' : 'Save new password';
  const ready = password.length >= 8 && password === again;

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await updatePassword(password);
      onDone();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <KeyboardSafe style={{ backgroundColor: c.bg }}>
      <ScrollView keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets
        contentContainerStyle={[column(columnWidth.form), { padding: 26, paddingTop: insets.top + 60, paddingBottom: insets.bottom + 26 }]}>
        <BrandMark size={40} />
        <Text accessibilityRole="header" style={[t.pageTitle, { color: c.txt, marginTop: 20 }]}>Choose a new password</Text>
        <Text style={[t.bodySm, { color: c.txt2, marginTop: 8 }]}>Your other devices will be signed out.</Text>
        <SectionHeading style={{ marginTop: 26, marginBottom: 11 }}>New password</SectionHeading>
        <Field value={password} onChange={setPassword} placeholder="8+ characters" label="New password" secure icon="lock" />
        <SectionHeading style={{ marginTop: 20, marginBottom: 11 }}>Type it again</SectionHeading>
        <Field value={again} onChange={setAgain} placeholder="The same password" label="New password again" secure icon="lock" />
        {error && <Text accessibilityRole="alert" style={[t.bodySm, { color: c.danger, marginTop: 14 }]}>{error}</Text>}
        <View style={{ gap: 10, marginTop: 22 }}>
          <VoltButton label={label} icon="check" enabled={ready} busy={busy} busyLabel="Saving…" onPress={() => void save()} />
          <Button label="Keep my old password" icon="x" full enabled={!busy} onPress={onDone} />
        </View>
      </ScrollView>
    </KeyboardSafe>
  );
}
