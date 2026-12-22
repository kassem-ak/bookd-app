import React, { useEffect, useMemo, useState } from 'react';
import { ScrollView, Text } from 'react-native';
import { Chip, FormSheet, Note, Row, VoltButton } from './ui';
import { fetchBlackouts, noteKey, SlotNotes } from '../lib/availability';
import { rescheduleSession } from '../lib/bookings';
import { beirutInstant, weekdayOf } from '../lib/calendarGrid';
import { fetchCoachAvailability, fetchCoachBusyTimes } from '../lib/queries';
import { bookableDays, WeekSlots } from '../overlays/BookingOverlay';
import { bookingDayLabel, errorMessage } from '../state/store';
import { useTheme } from '../theme';

export type Reschedulable = { id: string; coachId: string; scheduledFor: string; withName: string };

/** A new time for an upcoming session, from the same openings the booking
 *  screen offers. Its own current time is left out of the taken ones, so the
 *  hour around it is offered again. */
export function RescheduleSheet({ session, onClose, onDone }: {
  session: Reschedulable | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const { c, t } = useTheme();
  const [week, setWeek] = useState<WeekSlots | null | undefined>(undefined);
  const [notes, setNotes] = useState<SlotNotes>({});
  const [closed, setClosed] = useState<string[]>([]);
  const [taken, setTaken] = useState<number[]>([]);
  const [date, setDate] = useState<string | null>(null);
  const [slot, setSlot] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const id = session?.id;
  const coachId = session?.coachId;
  useEffect(() => {
    if (!coachId) return;
    let live = true;
    setWeek(undefined); setNotes({}); setDate(null); setSlot(null); setError(null);
    fetchCoachAvailability(coachId).then(
      (rows) => { if (live) { setWeek(rows ? rows.week : null); setNotes(rows?.notes ?? {}); } },
      () => { if (live) setWeek({}); },
    );
    fetchCoachBusyTimes(coachId).then((times) => { if (live) setTaken(times); });
    fetchBlackouts(coachId).then(
      (dates) => { if (live) setClosed(dates); },
      () => { if (live) setClosed([]); },
    );
    return () => { live = false; };
  }, [id, coachId]);

  const current = session ? Date.parse(session.scheduledFor) : NaN;
  const days = useMemo(
    () => (week === undefined ? [] : bookableDays(week, new Date(), closed, taken.filter((at) => at !== current))),
    [week, closed, taken, current],
  );
  const chosen = days.find((entry) => entry.date === date) ?? null;
  const note = chosen && slot ? notes[noteKey(weekdayOf(chosen.date), slot)] : undefined;

  const save = async () => {
    if (!session || !chosen || !slot) return;
    setBusy(true);
    setError(null);
    try {
      await rescheduleSession(session.id, beirutInstant(chosen.date, slot), slot);
      onDone();
    } catch (e) {
      setError(errorMessage(e) || 'Could not move that session.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <FormSheet visible={Boolean(session)} title="Move this session"
      subtitle={session ? `With ${session.withName}. They are told the new time.` : undefined}
      onClose={() => { if (!busy) onClose(); }}
      footer={(
        <VoltButton label="Move it here" icon="calendar" enabled={Boolean(chosen && slot) && !busy}
          busy={busy} busyLabel="Moving…" onPress={() => void save()} />
      )}>
      {week === undefined ? <Note>Loading their hours…</Note>
        : days.length === 0 ? <Note>No other time is free in the next few weeks. Message them to arrange one.</Note>
        : (
          <>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, paddingRight: 8 }}>
              {days.map((entry) => (
                <Chip key={entry.date} label={`${entry.dow} ${entry.day}`} active={entry.date === date}
                  accessibilityLabel={bookingDayLabel(entry.date)}
                  onPress={() => { setDate(entry.date); setSlot(null); }} />
              ))}
            </ScrollView>
            {chosen && (
              <Row style={{ flexWrap: 'wrap' }} gap={9}>
                {chosen.slots.map((entry) => (
                  <Chip key={entry} label={entry} active={entry === slot} onPress={() => setSlot(entry)} />
                ))}
              </Row>
            )}
            {note ? <Text style={[t.bodySm, { color: c.txt2 }]}>{note}</Text> : null}
          </>
        )}
      {error ? <Text accessibilityRole="alert" style={[t.bodySm, { color: c.danger }]}>{error}</Text> : null}
    </FormSheet>
  );
}
