import React, { ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { analyticsErrorCode, track } from '../lib/analytics';
import { Modal, Pressable, Text, View } from 'react-native';
import { OverlayHeader, OverlayScaffold } from '../components/Overlay';
import {
  Avatar, Button, Card, ConfirmSheet, ErrorNote, Icon, MicroBadge, Note, Row, SectionHeading,
} from '../components/ui';
import { RescheduleSheet } from '../components/RescheduleSheet';
import {
  BookingStatus, bookingStatusLabel, cancelBooking, confirmFulfilled, currentAppUserId, formatCents,
  markNoShow, sessionDidNotHappen,
} from '../lib/bookings';
import { ensureAppSession } from '../lib/session';
import { supabase } from '../lib/supabase';
import { initials } from '../state/models';
import { errorMessage, useStore } from '../state/store';
import { alpha, useTheme } from '../theme';

// The signed-in coach's own day, read from `bookings` (policy `book_party_read`
// lets either party read the row, so the coach_id filter is what makes it mine).
// It used to render six invented trainees under a demo coach's name.

type DaySession = {
  id: string;
  coachId: string;
  clientName: string;
  coachConfirmed: boolean;
  clientConfirmed: boolean;
  clientDenied: boolean;
  scheduledFor: string;
  slotLabel: string | null;
  status: BookingStatus;
  totalCents: number;
};

function firstRelated<T>(value: T | T[] | null | undefined): T | undefined {
  return Array.isArray(value) ? value[0] : (value ?? undefined);
}

// Local midnight to local midnight: the coach's day is the one on their clock,
// not UTC's.
function dayBounds(date: Date) {
  const start = new Date(date);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return { start: start.toISOString(), end: end.toISOString() };
}

function timeLabel(session: DaySession) {
  if (session.slotLabel) return session.slotLabel;
  const at = new Date(session.scheduledFor);
  if (Number.isNaN(at.getTime())) return 'Time to be confirmed';
  const hours = at.getHours();
  const period = hours >= 12 ? 'PM' : 'AM';
  const hour12 = hours % 12 === 0 ? 12 : hours % 12;
  return `${hour12}:${String(at.getMinutes()).padStart(2, '0')} ${period}`;
}

async function fetchDay(date: Date): Promise<DaySession[]> {
  const coachId = await currentAppUserId();
  const { start, end } = dayBounds(date);
  const { data, error } = await supabase
    .from('bookings')
    // users exposes only the non-sensitive columns; asking for more is refused.
    .select('id, scheduled_for, slot_label, status, total_cents, coach_confirmed_at, client_confirmed_at, client_denied_at, '
      + 'client:users!bookings_client_id_fkey(name)')
    .eq('coach_id', coachId)
    .gte('scheduled_for', start)
    .lt('scheduled_for', end)
    .order('scheduled_for', { ascending: true });
  if (error) throw error;
  return ((data ?? []) as any[]).map((row) => ({
    id: row.id,
    coachId,
    clientName: firstRelated<{ name?: string | null }>(row.client)?.name ?? 'Deleted account',
    coachConfirmed: Boolean(row.coach_confirmed_at),
    clientConfirmed: Boolean(row.client_confirmed_at),
    clientDenied: Boolean(row.client_denied_at),
    scheduledFor: row.scheduled_for,
    slotLabel: row.slot_label,
    status: row.status,
    totalCents: row.total_cents ?? 0,
  }));
}

/**
 * `guard_booking_status_transition` lets the coach move a booking to
 * confirmed/completed/no_show/cancelled. Selecting the row back is deliberate:
 * RLS turns a forbidden update into a silent zero-row success, and `.single()`
 * turns that into an error rather than a tick over nothing.
 */
// The coach used to write `completed` straight onto the row, alone. They are
// the one party to a session who gains by saying it happened, which is the
// wrong person to ask on their own -- so this stamps the coach's side and the
// server moves the session to completed only once the client has stamped
// theirs too.

const started = (session: DaySession) => new Date(session.scheduledFor).getTime() <= Date.now();
const live = (session: DaySession) => session.status === 'pending' || session.status === 'confirmed';
// The server leaves the session `confirmed` until the client answers too, so
// the coach's own stamp is what says there is nothing left to tap.
const canComplete = (session: DaySession) =>
  session.status === 'confirmed' && !session.coachConfirmed && started(session);
// After the start, and only while nobody has said it happened.
const canDispute = (session: DaySession) =>
  live(session) && started(session) && !session.coachConfirmed && !session.clientConfirmed;

type Closing = { kind: 'cancel' | 'no_show' | 'not_held'; session: DaySession };

const CLOSING = {
  cancel: {
    title: 'Cancel this session?',
    body: (name: string) => `${name} is told it is off. A pack session goes back to their pack.`,
    confirm: 'Cancel the session', working: 'Cancelling…',
  },
  no_show: {
    title: 'They did not show?',
    body: (name: string) => `${name} is told you marked them absent. The session still counts.`,
    confirm: 'They did not show', working: 'Saving…',
  },
  not_held: {
    title: 'It did not happen?',
    body: (name: string) => `The session is called off without blame and ${name} is told. A pack session goes back to their pack.`,
    confirm: 'It did not happen', working: 'Saving…',
  },
} as const;

export function CoachDayViewOverlay() {
  const { c, t } = useTheme();
  const s = useStore();
  const [selectedDate, setSelectedDate] = useState(() => new Date());
  const [sessions, setSessions] = useState<DaySession[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmSession, setConfirmSession] = useState<DaySession | null>(null);
  const [closing, setClosing] = useState<Closing | null>(null);
  const [closeError, setCloseError] = useState<string | null>(null);
  const [moving, setMoving] = useState<DaySession | null>(null);
  const loadId = useRef(0);

  const isToday = selectedDate.toDateString() === new Date().toDateString();
  const weekStart = new Date(selectedDate);
  weekStart.setDate(weekStart.getDate() - (weekStart.getDay() + 6) % 7);
  const weekDays = Array.from({ length: 7 }, (_, i) =>
    new Date(weekStart.getFullYear(), weekStart.getMonth(), weekStart.getDate() + i));
  const changeWeek = (offset: number) => setSelectedDate((date) =>
    new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset * 7));

  const load = useCallback(async () => {
    const requestId = ++loadId.current;
    setLoading(true);
    setError(null);
    setActionError(null);
    try {
      const rows = await fetchDay(selectedDate);
      if (requestId === loadId.current) setSessions(rows);
    } catch (e) {
      if (requestId !== loadId.current) return;
      setSessions([]);
      setError(errorMessage(e) || 'Could not load sessions for this day.');
    } finally {
      if (requestId === loadId.current) setLoading(false);
    }
  }, [selectedDate]);

  // A slower response for the previous day must not replace the selected day.
  useEffect(() => {
    void load();
    return () => { loadId.current += 1; };
  }, [load]);

  const complete = async (session: DaySession) => {
    if (busyId) return;
    setBusyId(session.id);
    setActionError(null);
    try {
      await confirmFulfilled(session.id);
      await load();
    } catch (e) {
      track('write_failed', { error_code: analyticsErrorCode(e) });
      setActionError(errorMessage(e) || 'Could not close out that session.');
    } finally {
      setBusyId(null);
      setConfirmSession(null);
    }
  };

  const close = async ({ kind, session }: Closing) => {
    if (busyId) return;
    setBusyId(session.id);
    setCloseError(null);
    try {
      if (kind === 'cancel') await cancelBooking(session.id);
      else if (kind === 'no_show') await markNoShow(session.id);
      else await sessionDidNotHappen(session.id);
      setClosing(null);
      await load();
    } catch (e) {
      track('write_failed', { error_code: analyticsErrorCode(e) });
      setCloseError(errorMessage(e) || 'Could not change that session.');
    } finally {
      setBusyId(null);
    }
  };
  const ask = (kind: Closing['kind'], session: DaySession) => { setCloseError(null); setClosing({ kind, session }); };
  const words = closing ? CLOSING[closing.kind] : null;

  return (
    <OverlayScaffold header={<OverlayHeader title="My day" onBack={s.closeOverlay} />}>
      <View style={{ paddingHorizontal: 18 }}>
        <Row style={{ justifyContent: 'space-between', marginBottom: 8 }}>
          <SectionHeading style={{ flex: 1 }}>{isToday ? 'Today' : selectedDate.toDateString()}</SectionHeading>
          <Pressable onPress={() => changeWeek(-1)} accessibilityRole="button" accessibilityLabel="Previous week" style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}>
            <Icon name="chevron-left" size={20} color={c.txt2} />
          </Pressable>
          <Pressable onPress={() => changeWeek(1)} accessibilityRole="button" accessibilityLabel="Next week" style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}>
            <Icon name="chevron-right" size={20} color={c.txt2} />
          </Pressable>
        </Row>
        <Row gap={4} style={{ marginBottom: 16 }}>
          {weekDays.map((date) => {
            const selected = date.toDateString() === selectedDate.toDateString();
            return (
              <Pressable
                key={date.toDateString()}
                onPress={() => setSelectedDate(date)}
                accessibilityRole="button"
                accessibilityLabel={`Show sessions for ${date.toDateString()}`}
                accessibilityState={{ selected }}
                style={{ flex: 1, minHeight: 56, borderRadius: 12, backgroundColor: selected ? c.volt : c.surface, alignItems: 'center', justifyContent: 'center', gap: 4 }}
              >
                <Text style={[t.caption, { color: selected ? c.ink : c.txt2 }]}>{date.toDateString().slice(0, 3)}</Text>
                <Text style={[t.labelSm, { color: selected ? c.ink : c.txt }]}>{date.getDate()}</Text>
              </Pressable>
            );
          })}
        </Row>

        {loading && <Note>Loading sessions…</Note>}
        {!loading && error && <ErrorNote message={error} onRetry={load} />}

        {!loading && !error && (
          <>
            {actionError && <Text style={[t.bodySm, { color: c.danger, marginBottom: 10 }]}>{actionError}</Text>}
            <View style={{ gap: 10 }}>
              {sessions.length === 0 ? (
                <Note>{isToday ? 'Nothing booked with you today.' : 'Nothing booked with you on this day.'}</Note>
              ) : (
                sessions.map((session) => {
                  const tint = statusTint(session.status, c);
                  return (
                    <Card key={session.id} style={{ padding: 14 }}>
                      <Row gap={11}>
                        <Avatar initials={initials(session.clientName)} size={40} radius={12} fontSize={14} />
                        <View style={{ flex: 1 }}>
                          <Text style={[t.name, { color: c.txt }]}>{session.clientName}</Text>
                          <Text style={[t.bodySm, { color: c.txt2, marginTop: 1 }]}>
                            {timeLabel(session)} · {formatCents(session.totalCents)}
                          </Text>
                        </View>
                        <MicroBadge label={bookingStatusLabel(session.status)} bg={tint.bg} fg={tint.fg} />
                      </Row>
                      {canComplete(session) && (
                        <Button
                          label="It happened"
                          icon="check"
                          tone="primary"
                          height={44}
                          full
                          style={{ marginTop: 12 }}
                          busy={busyId === session.id}
                          busyLabel="Saving…"
                          enabled={busyId !== session.id}
                          accessibilityLabel={`Confirm the session with ${session.clientName} happened`}
                          onPress={() => setConfirmSession(session)}
                        />
                      )}
                      {session.status === 'confirmed' && session.coachConfirmed && (
                        <Text style={[t.caption, { color: c.txt3, marginTop: 10 }]}>
                          You said this happened. Waiting on {session.clientName.split(' ')[0]}.
                        </Text>
                      )}
                      {live(session) && !session.coachConfirmed && session.clientConfirmed && (
                        <Text style={[t.caption, { color: c.txt2, marginTop: 10 }]}>
                          {session.clientName.split(' ')[0]} says this session happened.
                        </Text>
                      )}
                      {live(session) && !session.coachConfirmed && !session.clientConfirmed && session.clientDenied && (
                        <Text style={[t.caption, { color: c.txt2, marginTop: 10 }]}>
                          {session.clientName.split(' ')[0]} says this session did not happen.
                        </Text>
                      )}
                      {live(session) && !started(session) && (
                        <Row gap={14} style={{ marginTop: 10, flexWrap: 'wrap' }}>
                          {session.status === 'confirmed' && (
                            <Button label="Move" icon="calendar" enabled={busyId === null}
                              accessibilityLabel={`Move the ${timeLabel(session)} session with ${session.clientName}`}
                              onPress={() => setMoving(session)} />
                          )}
                          <Button label="Cancel session" icon="x" tone="danger" enabled={busyId === null}
                            accessibilityLabel={`Cancel the ${timeLabel(session)} session with ${session.clientName}`}
                            onPress={() => ask('cancel', session)} />
                        </Row>
                      )}
                      {canDispute(session) && (
                        <Row gap={14} style={{ marginTop: 10, flexWrap: 'wrap' }}>
                          {/* Not an answer to "it did not happen": the server refuses it too. */}
                          {!session.clientDenied && (
                            <Button label="They did not show" icon="user-x" tone="danger" enabled={busyId === null}
                              accessibilityLabel={`Mark ${session.clientName} absent from the ${timeLabel(session)} session`}
                              onPress={() => ask('no_show', session)} />
                          )}
                          <Button label="It did not happen" icon="x" enabled={busyId === null}
                            accessibilityLabel={`Say the ${timeLabel(session)} session with ${session.clientName} did not happen`}
                            onPress={() => ask('not_held', session)} />
                        </Row>
                      )}
                    </Card>
                  );
                })
              )}
            </View>
          </>
        )}
      </View>
      <Modal transparent visible={confirmSession !== null} animationType="fade" onRequestClose={() => { if (!busyId) setConfirmSession(null); }}>
        <View accessibilityViewIsModal style={{ flex: 1, backgroundColor: c.scrim, justifyContent: 'center', alignItems: 'center', padding: 24 }}>
          {confirmSession && (
            <Card style={{ width: '100%', maxWidth: 360, padding: 22 }}>
              <Text accessibilityRole="header" style={[t.overlayTitle, { color: c.txt, marginBottom: 10 }]}>
                Did this session happen?
              </Text>
              <Text style={[t.bodyLg, { color: c.txt2 }]}>
                You are saying the {timeLabel(confirmSession)} session with {confirmSession.clientName}
                {' '}took place. It only comes off their package once they confirm it too.
              </Text>
              <Row gap={12} style={{ marginTop: 22 }}>
                <Button label="Not yet" icon="x" style={{ flex: 1 }}
                  enabled={busyId === null}
                  accessibilityLabel="No, keep this session unchanged"
                  onPress={() => setConfirmSession(null)} />
                <Button label="It happened" icon="check" tone="primary" height={44}
                  style={{ flex: 1 }}
                  busy={busyId !== null} busyLabel="Saving…"
                  enabled={busyId === null}
                  accessibilityLabel={`Confirm the ${timeLabel(confirmSession)} session with ${confirmSession.clientName} happened`}
                  onPress={() => complete(confirmSession)} />
              </Row>
            </Card>
          )}
        </View>
      </Modal>
      <ConfirmSheet
        visible={closing !== null}
        title={words?.title ?? ''}
        body={closing && words ? words.body(closing.session.clientName.split(' ')[0]) : ''}
        confirmLabel={words?.confirm ?? ''}
        confirmIcon="x-circle"
        cancelLabel="Go back"
        busy={busyId !== null}
        busyLabel={words?.working}
        error={closeError}
        onCancel={() => { if (!busyId) setClosing(null); }}
        onConfirm={() => { if (closing) void close(closing); }}
      />
      <RescheduleSheet
        session={moving && { id: moving.id, coachId: moving.coachId, scheduledFor: moving.scheduledFor, withName: moving.clientName }}
        onClose={() => setMoving(null)}
        onDone={() => { setMoving(null); void load(); }}
      />
    </OverlayScaffold>
  );
}

// Same tokens the rest of the app uses: live = volt, waiting = amber, ended
// badly = danger, done = neutral.
function statusTint(status: BookingStatus, c: ReturnType<typeof useTheme>['c']) {
  if (status === 'confirmed') return { bg: alpha(c.volt, 0.14), fg: c.accent };
  if (status === 'pending') return { bg: alpha(c.amber, 0.18), fg: c.amberText };
  if (status === 'cancelled' || status === 'no_show') return { bg: alpha(c.danger, 0.12), fg: c.danger };
  return { bg: c.surface2, fg: c.txt2 };
}


