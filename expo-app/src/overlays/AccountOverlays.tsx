import React, { useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { OverlayHeader, OverlayScaffold } from '../components/Overlay';
import { Avatar, Button, Field, Row, VoltButton } from '../components/ui';
import { BlockedUser, fetchBlockedUsers } from '../lib/moderation';
import { changePassword } from '../lib/session';
import { initials } from '../state/models';
import { errorMessage, useStore } from '../state/store';
import { useTheme } from '../theme';

// The people this account has blocked, so a block can be undone.
export function BlockedPeopleOverlay() {
  const { c, t } = useTheme();
  const s = useStore();
  const [people, setPeople] = useState<BlockedUser[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  // Re-read when the store's list changes, so an unblock removes the row.
  const blockedKey = s.blockedIds.join(',');
  useEffect(() => {
    let active = true;
    setError(null);
    fetchBlockedUsers()
      .then((rows) => { if (active) setPeople(rows); })
      .catch((e) => { if (active) { setPeople([]); setError(errorMessage(e)); } });
    return () => { active = false; };
  }, [attempt, blockedKey, s.authUid]);

  return (
    <OverlayScaffold header={<OverlayHeader title="Blocked people" onBack={s.closeOverlay} />}>
      <View style={{ paddingHorizontal: 18, gap: 12 }}>
        {error && <>
          <Text accessibilityRole="alert" style={[t.bodySm, { color: c.danger }]}>{error}</Text>
          <VoltButton label="Try again" onPress={() => setAttempt(attempt + 1)} />
        </>}
        {people === null && !error && (
          <Text accessibilityLiveRegion="polite" style={[t.bodySm, { color: c.txt3 }]}>Loading…</Text>
        )}
        {people?.length === 0 && !error && (
          <Text style={[t.bodySm, { color: c.txt2 }]}>
            You have not blocked anyone. Someone you block cannot message you, book you or see you on the map.
          </Text>
        )}
        {people?.map((person) => (
          <Row key={person.id} gap={12} style={{ alignItems: 'center', minHeight: 56 }}>
            <Avatar initials={initials(person.name)} size={44} radius={14} />
            <Text numberOfLines={1} style={[t.name, { color: c.txt, flex: 1 }]}>{person.name}</Text>
            <Button label="Unblock" icon="unlock" busy={s.writeBusy === 'block'} busyLabel="Saving…"
              accessibilityLabel={`Unblock ${person.name}`} onPress={() => void s.toggleBlock(person.id)} />
          </Row>
        ))}
      </View>
    </OverlayScaffold>
  );
}

// For an account that signs in with an email and password.
export function ChangePasswordOverlay() {
  const { c, t } = useTheme();
  const s = useStore();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const problem = !current ? 'Enter your current password'
    : next.length < 8 ? 'Use at least 8 characters'
    : next === current ? 'Choose a new password' : null;

  const save = async () => {
    if (problem || busy) return;
    setBusy(true);
    setError(null);
    try {
      await changePassword(current, next);
      setDone(true);
      setCurrent('');
      setNext('');
    } catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  };

  return (
    <OverlayScaffold header={<OverlayHeader title="Change password" dirty={!done && (current !== '' || next !== '')} onBack={s.closeOverlay} />}
      bottomBar={<View style={{ padding: 16, gap: 10 }}>
        {error && <Text accessibilityRole="alert" style={[t.bodySm, { color: c.danger }]}>{error}</Text>}
        {done && <Text accessibilityLiveRegion="polite" style={[t.bodySm, { color: c.txt2 }]}>Your password is changed.</Text>}
        <VoltButton label={problem ?? 'Change password'} enabled={!problem} busy={busy} busyLabel="Saving…" onPress={() => void save()} />
      </View>}>
      <View style={{ paddingHorizontal: 18, gap: 14 }}>
        <Field label="Current password" value={current} onChange={(value) => { setCurrent(value); setDone(false); }} placeholder="Current password" secure />
        <Field label="New password" value={next} onChange={(value) => { setNext(value); setDone(false); }} placeholder="At least 8 characters" secure />
      </View>
    </OverlayScaffold>
  );
}
