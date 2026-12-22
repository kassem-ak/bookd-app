import React, { ReactNode, useCallback, useEffect, useState } from 'react';
import { analyticsErrorCode, track } from '../lib/analytics';
import { Pressable, Text, TextInput, View } from 'react-native';
import { ConfirmButton, ConfirmIconButton } from '../components/ItemMenu';
import { OverlayHeader, OverlayScaffold } from '../components/Overlay';
import {
  Avatar, Button, Card, ErrorNote, Icon, Note, Row, SectionHeading, VoltButton,
} from '../components/ui';
import { currentAppUserId, formatCents, formatExpiry, rateSession } from '../lib/bookings';
import {
  addPromo, CoachPricing, fetchMyPricing, money, parseMoney, removePackage, removePromo,
  savePackage, SessionPackage, setSessionRate,
} from '../lib/pricing';
import {
  decideCancellation, fetchCancellations, fetchClientPackages, isOpenRequest, PackageCancellation,
  PackageProgress, progressSummary, suggestedRefundCents,
} from '../lib/packages';
import { RefundNegotiation } from '../components/RefundNegotiation';
import { usePaymentConfig } from '../components/usePaymentConfig';
import { paymentsOn } from '../lib/payments';
import { ensureAppSession } from '../lib/session';
import { supabase } from '../lib/supabase';
import { initials } from '../state/models';
import { errorMessage, useStore } from '../state/store';
import { useTheme } from '../theme';

// ---------------------------------------------------------------------------
// Data access
//
// These surfaces used to render invented people. Everything below now comes
// from a real table the signed-in coach is actually allowed to read, and every
// write is selected back — RLS turns a forbidden write into a silent zero-row
// success, and `.single()` turns that into an error instead of a lie on screen.
// The pattern is `lib/bookings.ts`; it lives here rather than in lib/ because
// no other screen consumes it.
// ---------------------------------------------------------------------------

type ClientPack = {
  id: string;
  clientName: string;
  label: string;
  used: number;
  total: number;
  expiresOn: string | null;
};

type Trainee = { id: string; bookingId: string; name: string; stars: number | null };

type CoachPackage = { id: string; sessions: number; priceCents: number };

type CoachPromo = { id: string; code: string; pct: number; createdAt: string };

// PostgREST returns an embedded to-one relation as an object or a single-element
// array depending on the join; normalise once.
function firstRelated<T>(value: T | T[] | null | undefined): T | undefined {
  return Array.isArray(value) ? value[0] : (value ?? undefined);
}

function personName(value: { name?: string | null } | { name?: string | null }[] | null | undefined) {
  return firstRelated(value)?.name ?? 'Deleted account';
}

// Policy `bal_party` lets either side read the balance, so filtering on
// coach_id is what makes this "my clients' packs" rather than my own.
async function fetchClientPacks(): Promise<ClientPack[]> {
  const coachId = await currentAppUserId();
  const { data, error } = await supabase
    .from('client_package_balances')
    .select('id, label, used, total, expires_on, client:users!client_package_balances_client_id_fkey(name)')
    .eq('coach_id', coachId);
  if (error) throw error;
  return ((data ?? []) as any[]).map((row) => ({
    id: row.id,
    clientName: personName(row.client),
    label: row.label ?? 'Session pack',
    used: row.used ?? 0,
    total: row.total ?? 0,
    expiresOn: row.expires_on,
  }));
}

/**
 * You may rate only someone you actually trained, so the list is the distinct
 * clients of this coach's completed sessions. The rating sits on the latest of
 * them, through `rate_session`, the only way a rating is written.
 */
async function fetchTrainees(): Promise<Trainee[]> {
  const coachId = await currentAppUserId();
  const { data, error } = await supabase
    .from('bookings')
    .select('id, client_id, client:users!bookings_client_id_fkey(name)')
    .eq('coach_id', coachId)
    .eq('status', 'completed')
    .order('scheduled_for', { ascending: false });
  if (error) throw error;

  const latest = new Map<string, Trainee>();
  for (const row of (data ?? []) as any[]) {
    if (row.client_id && !latest.has(row.client_id)) {
      latest.set(row.client_id, { id: row.client_id, bookingId: row.id, name: personName(row.client), stars: null });
    }
  }
  if (latest.size === 0) return [];

  const { data: mine, error: reviewError } = await supabase
    .from('reviews')
    .select('booking_id, stars')
    .eq('author_id', coachId)
    .in('booking_id', [...latest.values()].map((trainee) => trainee.bookingId));
  if (reviewError) throw reviewError;

  const stars = new Map<string, number>();
  for (const row of (mine ?? []) as { booking_id: string; stars: number }[]) stars.set(row.booking_id, row.stars);
  return [...latest.values()].map((trainee) => ({ ...trainee, stars: stars.get(trainee.bookingId) ?? null }));
}

// ponytail: random suffix, uniqueness enforced by the (coach_id, code) index —
// a collision surfaces as a save error, which is honest. Server-side generation
// if codes ever need to be guess-proof.
function promoSuffix() {
  return Math.random().toString(36).replace(/[^a-z0-9]/g, '').slice(0, 4).toUpperCase().padEnd(4, 'X');
}

const errorText = (e: unknown, fallback: string) => (errorMessage(e) || fallback);

// ---------------------------------------------------------------------------
// Clients: their packages and the ratings you give them
// ---------------------------------------------------------------------------

// The screen used to open on appointment requests, which nothing in the app
// creates: bookings are confirmed at once. What it actually holds is clients.
export function CoachRequestsOverlay() {
  const { c, t } = useTheme();
  const s = useStore();
  const [packs, setPacks] = useState<ClientPack[]>([]);
  const [trainees, setTrainees] = useState<Trainee[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [balances, rateable] = await Promise.all([fetchClientPacks(), fetchTrainees()]);
      setPacks(balances);
      setTrainees(rateable);
    } catch (e) {
      setPacks([]);
      setTrainees([]);
      setError(errorText(e, 'Could not load your clients.'));
    } finally {
      setLoading(false);
    }
  }, []);

  // The router unmounts the overlay when it closes, so one load on mount is the
  // whole lifecycle; every write below re-runs it.
  useEffect(() => {
    void load();
  }, [load]);

  const rate = async (trainee: Trainee, stars: number) => {
    setBusyId(trainee.id);
    setActionError(null);
    try {
      await rateSession({ sessionId: trainee.bookingId, kind: 'coach', stars });
      setTrainees((list) => list.map((x) => (x.id === trainee.id ? { ...x, stars } : x)));
    } catch (e) {
      track('write_failed', { error_code: analyticsErrorCode(e) });
      setActionError(errorText(e, 'Could not save that rating.'));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <OverlayScaffold header={<OverlayHeader title="Clients" onBack={s.closeOverlay} />}>
      <View style={{ paddingHorizontal: 18 }}>
        {loading && <Note>Loading your clients…</Note>}
        {!loading && error && <ErrorNote message={error} onRetry={load} />}

        {!loading && !error && (
          <>
            {actionError && <Text style={[t.bodySm, { color: c.danger, marginBottom: 10 }]}>{actionError}</Text>}

            <SectionHeading style={{ marginBottom: 11 }}>Client packages</SectionHeading>
            <View style={{ gap: 10 }}>
              {packs.length === 0 ? (
                <Note>No client has an active package with you yet.</Note>
              ) : (
                packs.map((p) => <ClientPackCard key={p.id} pack={p} />)
              )}
            </View>

            <SectionHeading style={{ marginTop: 22, marginBottom: 11 }}>Rate your trainees</SectionHeading>
            <View style={{ gap: 10 }}>
              {trainees.length === 0 ? (
                <Note>You can rate a trainee once you have completed a session with them.</Note>
              ) : (
                trainees.map((trainee) => (
                  <Card key={trainee.id} style={{ padding: 15 }}>
                    <Row gap={11}>
                      <Avatar initials={initials(trainee.name)} size={40} radius={12} fontSize={14} />
                      <View style={{ flex: 1 }}>
                        <Text style={[t.name, { color: c.txt }]}>{trainee.name}</Text>
                        <Text style={[t.bodySm, { color: c.txt2, marginTop: 1 }]}>
                          {trainee.stars
                            ? `You rated ${trainee.stars}/5`
                            : 'Not rated yet'}
                        </Text>
                      </View>
                    </Row>
                    <Row style={{ marginTop: 12, justifyContent: 'center' }} gap={6}>
                      {[1, 2, 3, 4, 5].map((n) => (
                        <Pressable
                          key={n}
                          onPress={() => rate(trainee, n)}
                          disabled={busyId === trainee.id}
                          // One of a set, not five separate commands -- and a
                          // tap writes a review immediately, which is the worst
                          // place in the app to be missing the 44pt floor.
                          accessibilityRole="radio"
                          accessibilityLabel={`Rate ${trainee.name} ${n} out of 5`}
                          accessibilityState={{ selected: (trainee.stars ?? 0) >= n, disabled: busyId === trainee.id }}
                          hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
                          style={{ minHeight: 44, minWidth: 40, alignItems: 'center', justifyContent: 'center' }}
                        >
                          <Text style={{ fontSize: 30, color: (trainee.stars ?? 0) >= n ? c.amber : c.mono }}>★</Text>
                        </Pressable>
                      ))}
                    </Row>
                  </Card>
                ))
              )}
            </View>
            <Text style={[t.bodySm, { color: c.txt3, marginTop: 14 }]}>
              You can rate only trainees you have completed a session with. A new rating replaces your previous one.
            </Text>
          </>
        )}
      </View>
    </OverlayScaffold>
  );
}

function ClientPackCard({ pack }: { pack: ClientPack }) {
  const { c, t } = useTheme();
  const expiry = formatExpiry(pack.expiresOn);
  // A zero total would divide by zero and, worse, imply a full bar.
  const progress = pack.total > 0 ? Math.min(Math.max(pack.used / pack.total, 0), 1) : 0;
  const left = Math.max(pack.total - pack.used, 0);
  return (
    <Card style={{ paddingHorizontal: 14, paddingVertical: 13 }}>
      <Row style={{ justifyContent: 'space-between' }}>
        <Row gap={11}>
          <Avatar initials={initials(pack.clientName)} size={38} radius={11} fontSize={13} />
          <View>
            <Text style={[t.labelSm, { color: c.txt }]}>
              {pack.clientName} · {pack.label}
            </Text>
            <Text style={[t.caption, { color: c.txt2, marginTop: 1 }]}>
              {pack.used} of {pack.total} used{expiry ? ` · ${expiry}` : ''}
            </Text>
          </View>
        </Row>
        <Text style={[t.priceSm, { color: c.accent }]}>{left} left</Text>
      </Row>
      <View
        style={{ height: 6, borderRadius: 999, backgroundColor: c.surface2, overflow: 'hidden', marginTop: 10 }}
      >
        <View style={{ width: `${progress * 100}%`, height: 6, borderRadius: 999, backgroundColor: c.volt }} />
      </View>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Schedule
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// Packages & promos
// ---------------------------------------------------------------------------

export function CoachPackagesOverlay() {
  const { c, t } = useTheme();
  const s = useStore();
  const payConfig = usePaymentConfig();
  const promosOn = paymentsOn(payConfig, 'session') || paymentsOn(payConfig, 'package');
  const [pricing, setPricing] = useState<CoachPricing | null>(null);
  // What each client has left of a pack they bought. The same view the client
  // reads, from the other side -- so the two cannot show different numbers.
  const [clients, setClients] = useState<PackageProgress[]>([]);
  // Open cancellation requests, keyed by client+package. The refund box starts
  // at the unused share of what was paid -- the arithmetic the coach would do
  // anyway -- and stays editable, because it is their money and their call.
  const [requests, setRequests] = useState<PackageCancellation[]>([]);
  // Only the packs with a cancellation still open. A settled one needs nothing
  // from the coach, and the client's own screen already reports the outcome.
  const awaiting = clients.filter((pack) => requests.some(
    (r) => r.clientId === pack.clientId
      && r.packageId === pack.packageId
      && isOpenRequest(r.status),
  ));
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  // Everything is typed. Steppers could only reach a price by tapping towards
  // it, which is fine for 5 sessions and absurd for $400 -- and they could not
  // express "$37.50" at all.
  const [rate, setRate] = useState('');
  const [drafts, setDrafts] = useState<Record<string, { sessions: string; price: string }>>({});
  const [newSessions, setNewSessions] = useState('');
  const [newPrice, setNewPrice] = useState('');
  const [promoCode, setPromoCode] = useState('');
  const [promoPct, setPromoPct] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [current, sold, asked] = await Promise.all([
        fetchMyPricing(), fetchClientPackages(), fetchCancellations(),
      ]);
      setPricing(current);
      setClients(sold);
      // 'offered' is still open -- the figure is being argued over.
      setRequests(asked.filter(
        (request) => request.status === 'requested' || request.status === 'offered',
      ));
      setRate(current.rateCents ? money(current.rateCents) : '');
      setDrafts({});
    } catch (e) {
      setPricing(null);
      setClients([]);
      setRequests([]);
      setError(errorText(e, 'Could not load your packages.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  // Every write re-reads. A price list showing a figure the server refused is
  // the one thing it must never do.
  const [saved, setSaved] = useState<string | null>(null);

  const run = async (write: () => Promise<void>, fallback: string) => {
    setBusy(true);
    setActionError(null);
    setSaved(null);
    try {
      await write();
      await load();
      s.set('profileRevision', s.profileRevision + 1);
    } catch (e) {
      track('write_failed', { error_code: analyticsErrorCode(e) });
      setActionError(errorText(e, fallback));
    } finally {
      setBusy(false);
    }
  };

  const draftFor = (pkg: SessionPackage) =>
    drafts[pkg.id] ?? { sessions: String(pkg.sessions), price: money(pkg.priceCents) };
  const setDraft = (id: string, change: Partial<{ sessions: string; price: string }>) =>
    setDrafts((current) => ({
      ...current,
      [id]: { ...(current[id] ?? { sessions: '', price: '' }), ...change } as { sessions: string; price: string },
    }));

  // Dirty-gated like the package save beside it, and it says so afterwards:
  // every other write on this screen was silent, so a coach had no way to tell
  // a save from a no-op.
  const rateDirty = pricing !== null && parseMoney(rate) !== pricing.rateCents;

  const saveRate = () => {
    const cents = parseMoney(rate);
    if (cents === null) { setActionError('Enter a rate like 45 or 45.50.'); return; }
    void run(async () => {
      await setSessionRate(cents);
      track('coach_rate_set');
      setSaved('Rate saved. Discover shows it now.');
    }, 'Could not save your rate.');
  };

  const savePkg = (pkg: SessionPackage) => {
    const draft = draftFor(pkg);
    const sessions = Number(draft.sessions.replace(/[^0-9]/g, ''));
    const cents = parseMoney(draft.price);
    if (cents === null) { setActionError('Enter a package price like 400 or 399.99.'); return; }
    void run(() => savePackage({ id: pkg.id, sessions, priceCents: cents, active: pkg.active }),
      'Could not save that package.');
  };

  const addPackage = () => {
    const sessions = Number(newSessions.replace(/[^0-9]/g, ''));
    const cents = parseMoney(newPrice);
    if (cents === null) { setActionError('Enter a package price like 400 or 399.99.'); return; }
    void run(async () => {
      await savePackage({ sessions, priceCents: cents });
      track('coach_package_added');
      setNewSessions(''); setNewPrice('');
    }, 'Could not add that package.');
  };

  const addCode = () => {
    const pct = Number(promoPct.replace(/[^0-9]/g, ''));
    void run(async () => {
      await addPromo(promoCode, pct);
      track('coach_promo_added');
      setPromoCode(''); setPromoPct('');
    }, 'Could not create that promo code.');
  };

  // What a new package works out at per session, shown while it is being typed
  // -- the reason to sell a block is that it is cheaper, and the coach should
  // see that before they save rather than after.
  const perSession = (sessionsText: string, priceText: string) => {
    const sessions = Number(sessionsText.replace(/[^0-9]/g, ''));
    const cents = parseMoney(priceText);
    if (!sessions || cents === null) return null;
    return money(Math.round(cents / sessions));
  };

  return (
    <OverlayScaffold header={<OverlayHeader title="Packages, pricing & promos" onBack={s.closeOverlay} />}>
      <View style={{ paddingHorizontal: 18 }}>
        {loading && <Note>Loading your packages…</Note>}
        {!loading && error && <ErrorNote message={error} onRetry={load} />}

        {!loading && !error && pricing && (
          <>
            {actionError && <Text style={[t.bodySm, { color: c.danger, marginBottom: 10 }]}>{actionError}</Text>}

            <SectionHeading style={{ marginBottom: 11 }}>Your rate</SectionHeading>
            <Text style={[t.bodySm, { color: c.txt2, marginBottom: 11 }]}>
              What one session with you costs. This is the price people see in Discover and on the Book button.
            </Text>
            <Row gap={10} style={{ alignItems: 'center' }}>
              <Text style={[t.price, { color: c.accent }]}>$</Text>
              <View style={{ flex: 1 }}>
                <MoneyField value={rate} onChange={setRate} label="Price per session" placeholder="45" />
              </View>
              {/* This is the number Discover shows and the Book button quotes,
                  so it is a primary -- it used to be the quietest control on a
                  page whose other three saves were all volt. */}
              <VoltButton label="Save" icon="check" height={44} enabled={!busy && rateDirty}
                busy={busy} busyLabel="Saving…" onPress={saveRate}
                accessibilityLabel="Save your rate per session" />
            </Row>
            {saved && (
              <Text accessibilityLiveRegion="polite"
                style={[t.bodySm, { color: c.accent, marginTop: 8 }]}>{saved}</Text>
            )}
            <Text style={[t.bodySm, { color: c.txt3, marginTop: 8 }]}>
              Leave it at 0 and BOOK’D quotes nothing rather than guessing a figure for you.
            </Text>

            <SectionHeading style={{ marginTop: 26, marginBottom: 11 }}>Your packages</SectionHeading>
            <View style={{ gap: 11 }}>
              {pricing.packages.length === 0 ? (
                <Note>You have no packages on sale yet. Add one below.</Note>
              ) : (
                pricing.packages.map((pkg) => {
                  const draft = draftFor(pkg);
                  const dirty = draft.sessions !== String(pkg.sessions) || draft.price !== money(pkg.priceCents);
                  const each = perSession(draft.sessions, draft.price);
                  return (
                    <Card key={pkg.id} style={{ padding: 15, gap: 10 }}>
                      <Row style={{ alignItems: 'center' }}>
                        <View style={{ flex: 1 }}>
                          <Text style={[t.name, { color: c.txt }]}>
                            {pkg.sessions === 1 ? 'Single session' : `${pkg.sessions}-session pack`}
                          </Text>
                          <Text style={[t.bodySm, { color: c.txt2, marginTop: 2 }]}>
                            {each ? `$${each} per session` : 'Enter a number of sessions and a price'}
                          </Text>
                        </View>
                        <ConfirmIconButton
                          icon="x"
                          accessibilityLabel={`Remove the ${pkg.sessions}-session package`}
                          confirm={{
                            title: `Remove the ${pkg.sessions}-session package?`,
                            body: 'It comes off your price list. Clients who already bought it keep what they paid for.',
                            confirmLabel: 'Remove it',
                          }}
                          busy={busy}
                          size={14}
                          color={c.txt2}
                          onPress={() => run(() => removePackage(pkg.id), 'Could not remove that package.')}
                        />
                      </Row>
                      <Row gap={10} style={{ alignItems: 'center' }}>
                        <View style={{ width: 96 }}>
                          <MoneyField value={draft.sessions} onChange={(sessions) => setDraft(pkg.id, { sessions })}
                            label={`Sessions in the ${pkg.sessions}-session package`} placeholder="10" />
                        </View>
                        <Text style={[t.bodySm, { color: c.txt3 }]}>sessions</Text>
                        <View style={{ flex: 1 }} />
                        <Text style={[t.price, { color: c.accent }]}>$</Text>
                        <View style={{ width: 110 }}>
                          <MoneyField value={draft.price} onChange={(price) => setDraft(pkg.id, { price })}
                            label={`Total price of the ${pkg.sessions}-session package`} placeholder="400" />
                        </View>
                      </Row>
                      {dirty && (
                        <Row gap={12}>
                          <View style={{ flex: 1 }}>
                            <VoltButton label="Save package" busy={busy} busyLabel="Saving…"
                              enabled={!busy} onPress={() => savePkg(pkg)} />
                          </View>
                          <Button label="Undo" icon="rotate-ccw" enabled={!busy}
                            accessibilityLabel="Discard these changes"
                            onPress={() => setDrafts((current) => {
                              const next = { ...current };
                              delete next[pkg.id];
                              return next;
                            })} />
                        </Row>
                      )}
                    </Card>
                  );
                })
              )}

              <Card style={{ padding: 15, gap: 10, borderStyle: 'dashed' }}>
                <Text style={[t.labelSm, { color: c.txt2 }]}>New package</Text>
                <Row gap={10} style={{ alignItems: 'center' }}>
                  <View style={{ width: 96 }}>
                    <MoneyField value={newSessions} onChange={setNewSessions}
                      label="Sessions in the new package" placeholder="10" />
                  </View>
                  <Text style={[t.bodySm, { color: c.txt3 }]}>sessions</Text>
                  <View style={{ flex: 1 }} />
                  <Text style={[t.price, { color: c.accent }]}>$</Text>
                  <View style={{ width: 110 }}>
                    <MoneyField value={newPrice} onChange={setNewPrice}
                      label="Total price of the new package" placeholder="400" />
                  </View>
                </Row>
                {perSession(newSessions, newPrice) && (
                  <Text style={[t.bodySm, { color: c.txt2 }]}>
                    ${perSession(newSessions, newPrice)} per session
                  </Text>
                )}
                <VoltButton label="Add package" busy={busy} busyLabel="Saving…"
                  enabled={newSessions.trim() !== '' && newPrice.trim() !== '' && !busy}
                  onPress={addPackage} />
              </Card>
            </View>
            <Text style={[t.bodySm, { color: c.txt3, marginTop: 12 }]}>
              Packages are live on your public profile — clients book from exactly this list. A package is two or more
              sessions; a single session uses your rate above.
            </Text>

            {/* "Packs your clients are on" used to sit here: every client, every
                remaining count, on a screen about setting prices. The numbers
                are the client's and they already see them.

                What could not go with it is the answer to a cancellation --
                this is the only place a coach can give one -- so what is left
                is that, and only when there is one waiting. */}
            {awaiting.length > 0 && (
              <>
                <SectionHeading style={{ marginTop: 26, marginBottom: 11 }}>
                  Waiting on your answer
                </SectionHeading>
                <View style={{ gap: 10 }}>
                  {awaiting.map((pack) => {
                    const key = pack.clientId + pack.packageId;
                    const request = requests.find(
                      (r) => r.clientId === pack.clientId && r.packageId === pack.packageId,
                    )!;
                    const sold = pricing?.packages.find((p) => p.id === pack.packageId);
                    const suggested = sold ? suggestedRefundCents(pack, sold.priceCents) : 0;
                    return (
                      <Card key={key} style={{ padding: 14, gap: 10 }}>
                        <View>
                          <Text style={[t.name, { color: c.txt }]}>{pack.withName}</Text>
                          <Text style={[t.bodySm, { color: c.txt2, marginTop: 2 }]}>
                            {pack.total}-session pack · {pack.remaining} left · asked to cancel
                          </Text>
                        </View>
                        <RefundNegotiation request={request}
                          suggestedCents={suggested}
                          onSettled={load} />
                        {/* Refusing is the branch that ends in a "no" for
                            somebody else and cannot be reversed here. */}
                        <ConfirmButton label="Decline the cancellation" icon="x" enabled={!busy}
                          accessibilityLabel={`Decline the cancellation from ${pack.withName}`}
                          confirm={{
                            title: 'Decline this cancellation?',
                            body: 'The package stays as it is and the client is told you have refused. '
                              + 'They can ask again.',
                            confirmLabel: 'Decline it',
                          }}
                          onPress={() => run(
                            () => decideCancellation(request.id, 'rejected'),
                            'Could not decline that request.',
                          )} />
                      </Card>
                    );
                  })}
                </View>
              </>
            )}


            {/* A code is entered only at checkout, and there is no checkout
                while payments are off: a code made then has nowhere to go. */}
            {promosOn && (<>
            <SectionHeading style={{ marginTop: 26, marginBottom: 11 }}>Promo codes</SectionHeading>
            <Text style={[t.bodySm, { color: c.txt3, marginBottom: 11 }]}>
              Write your own code and the discount it carries. Members enter it when they pay.
            </Text>
            <Row gap={10} style={{ alignItems: 'center' }}>
              <View style={{ flex: 1 }}>
                <MoneyField value={promoCode} onChange={setPromoCode} label="Promo code" placeholder="SUMMER20" />
              </View>
              <View style={{ width: 84 }}>
                <MoneyField value={promoPct} onChange={setPromoPct} label="Percentage off" placeholder="20" />
              </View>
              <Text style={[t.price, { color: c.accent }]}>%</Text>
            </Row>
            <View style={{ marginTop: 12 }}>
              <VoltButton label="Add promo code" enabled={promoCode.trim().length > 2 && promoPct.trim() !== '' && !busy}
                busy={busy} busyLabel="Saving…" onPress={addCode} />
            </View>

            <SectionHeading style={{ marginTop: 24, marginBottom: 11 }}>Your promo codes</SectionHeading>
            <View style={{ gap: 10 }}>
              {pricing.promos.length === 0 ? (
                <Note>No promo codes to show.</Note>
              ) : (
                pricing.promos.map((promo) => (
                  <PromoCard
                    key={promo.id}
                    code={promo.code}
                    sub={`${promo.pct}% off`}
                    onRemove={() => run(() => removePromo(promo.id), 'Could not remove that promo.')}
                    removeLabel={`Remove promo code ${promo.code}`}
                    disabled={busy}
                  />
                ))
              )}
            </View>
            </>)}
          </>
        )}
      </View>
    </OverlayScaffold>
  );
}

// ---------------------------------------------------------------------------
// Shared bits
// ---------------------------------------------------------------------------

// A plain typed field. `Field` in components/ui is the same shape; this one
// exists because these sit inside rows that size themselves, and it keeps the
// accessible name required without the leading-icon plumbing.
function MoneyField({ value, onChange, label, placeholder }: {
  value: string; onChange: (text: string) => void; label: string; placeholder: string;
}) {
  const { c, t } = useTheme();
  return (
    <TextInput
      value={value}
      onChangeText={onChange}
      placeholder={placeholder}
      placeholderTextColor={c.txt3}
      accessibilityLabel={label}
      // decimal-pad rather than number-pad: prices have decimal points, and a
      // promo code needs letters, so that one falls back to the default.
      keyboardType={placeholder === 'SUMMER20' ? 'default' : 'decimal-pad'}
      autoCapitalize={placeholder === 'SUMMER20' ? 'characters' : 'none'}
      style={[t.label, { color: c.txt, backgroundColor: c.surface, borderColor: c.line, borderWidth: 1,
        borderRadius: 12, paddingHorizontal: 12, paddingVertical: 11, minHeight: 44 }]}
    />
  );
}

function PromoCard({
  code,
  sub,
  onRemove,
  removeLabel,
  disabled = false,
}: {
  code: string;
  sub: string;
  onRemove: () => void;
  removeLabel: string;
  disabled?: boolean;
}) {
  const { c, t } = useTheme();
  return (
    <Card>
      <Row style={{ paddingHorizontal: 14, paddingVertical: 13 }}>
        <View style={{ flex: 1 }}>
          <Text style={{ fontFamily: 'monospace', fontWeight: '700', fontSize: 15, letterSpacing: 0.5, color: c.accent }}>
            {code}
          </Text>
          <Text style={[t.bodySm, { color: c.txt2, marginTop: 2 }]}>{sub}</Text>
        </View>
        <ConfirmIconButton
          icon="x"
          accessibilityLabel={removeLabel}
          confirm={{
            title: `Remove ${code}?`,
            body: 'Nobody can use this code again. Bookings already made with it are unaffected.',
            confirmLabel: 'Remove it',
          }}
          busy={disabled}
          size={12}
          color={c.txt2}
          onPress={onRemove}
        />
      </Row>
    </Card>
  );
}


