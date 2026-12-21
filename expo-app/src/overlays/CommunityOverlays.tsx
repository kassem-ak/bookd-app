import React, { useEffect, useState } from 'react';
import { Image, Linking, Pressable, Text, View } from 'react-native';
import { CheckoutPanel } from '../components/CheckoutPanel';
import { CommunityFields } from '../components/CommunityFields';
import { MissingSubject, OverlayHeader, OverlayScaffold } from '../components/Overlay';
import {
  Button, Card, Chip, ConfirmSheet, Field, Icon, IconButton, MicroBadge, Row,
  SectionHeading, Segmented, StripedPlaceholder, VoltButton,
} from '../components/ui';
import { usePaymentConfig } from '../components/usePaymentConfig';
import {
  draftProblem, EventDetail, EventDraft, EventPhoto, feeLabel, fetchEvent, fetchEventPhotos,
  fetchJoinLink, mapsUrl, placeAddress, PlaceSuggestion, PLATFORMS, PRIVACY_CHOICES, rsvpToEvent,
  searchPlaces,
} from '../lib/events';
import { DatePickerSheet } from '../components/DatePickerSheet';
import { fetchAwaitingPayment, paymentsOn } from '../lib/payments';
import { isMeetup } from '../state/models';
import * as D from '../state/sampleData';
import { isExplicit, useOnReturn, useStore } from '../state/store';
import { alpha, useTheme } from '../theme';

export function EventDetailOverlay() {
  const { c, t } = useTheme();
  const s = useStore();
  const ev = s.allEvents().find((item) => item.id === s.eventId);
  const going = ev ? s.goingEvents.includes(ev.id) : false;

  // The parts of an event that live on the row rather than in the store's
  // list: what it is about, what it costs, who can see it, and its pictures.
  // Read here so a failure costs this section and not the whole page.
  const [detail, setDetail] = useState<EventDetail | null>(null);
  const [photos, setPhotos] = useState<EventPhoto[]>([]);
  const [withdrawing, setWithdrawing] = useState(false);
  const paymentConfig = usePaymentConfig();
  const eventTakesPayment = paymentsOn(paymentConfig, 'event') && (detail?.feeCents ?? 0) > 0;
  const [paying, setPaying] = useState(false);
  const [rsvpError, setRsvpError] = useState<string | null>(null);
  const [rsvpBusy, setRsvpBusy] = useState(false);
  const [joinLink, setJoinLink] = useState<string | null>(null);
  const evId = ev?.id ?? null;
  const [visit, setVisit] = useState(0);
  useOnReturn(() => setVisit(visit + 1));
  useEffect(() => { setPaying(false); setRsvpError(null); setRsvpBusy(false); }, [evId]);
  useEffect(() => {
    if (!evId) { setDetail(null); setPhotos([]); return; }
    let active = true;
    void (async () => {
      const found = await fetchEvent(evId).catch(() => null);
      if (!active) return;
      setDetail(found);
      if (!found) { setPhotos([]); return; }
      const gallery = await fetchEventPhotos(found.id).catch(() => [] as EventPhoto[]);
      if (active) setPhotos(gallery);
      const link = found.mode === 'online' ? await fetchJoinLink(found.id).catch(() => null) : null;
      if (active) setJoinLink(link);
    })();
    return () => { active = false; };
  }, [evId, visit]);

  // The event's own community: from the feed there is no other.
  const manages = s.canModerateCommunity(ev?.communityId);
  // The server refuses leaving once the event has started; so does the button.
  const started = detail?.startsAt ? Date.parse(detail.startsAt) <= Date.now() : false;
  if (!ev) return <MissingSubject title="Event" message="This event is no longer listed." onBack={s.closeOverlay} />;
  return (
    <OverlayScaffold
      header={<OverlayHeader title={ev.type} onBack={s.closeOverlay}
        trailing={manages ? (
          <IconButton icon="edit-2" accessibilityLabel="Edit this event"
            onPress={() => s.set('overlay', 'manageEvent')} />
        ) : undefined} />}
      bottomBar={
        <View style={{ backgroundColor: c.bg, borderTopColor: c.line, borderTopWidth: 1, padding: 16 }}>
          {/* A byte-for-byte copy of VoltButton with no accessibilityRole --
              the most important control in the overlay was invisible to
              assistive tech. */}
          {/* A fee is said out loud next to the button that commits to it.
              BOOK'D cannot take the money, so the button must not imply it
              has been taken. */}
          {(detail?.feeCents ?? 0) > 0 && (
            <Text style={[t.bodySm, { color: c.amberText, marginBottom: 10 }]}>
              {eventTakesPayment
                ? `${feeLabel(detail!.feeCents)} per person, paid now and held by BOOK'D until the event.`
                : `${feeLabel(detail!.feeCents)} per person, settled with the organiser directly.`}
            </Text>
          )}
          {paying && (
            <View style={{ marginBottom: 12 }}>
              <CheckoutPanel
                subjectId={ev.id}
                onPaid={() => { setPaying(false); void s.toggleGoing(ev.id); }}
                onNone={() => { setPaying(false); setRsvpError('Your place was released. Try again.'); }}
              />
            </View>
          )}
          {rsvpError && <Text accessibilityRole="alert" style={[t.bodySm, { color: c.danger, marginBottom: 10 }]}>{rsvpError}</Text>}
          <Button
            label={going ? "You're going" : (detail?.feeCents ?? 0) > 0 ? `I'm going · ${feeLabel(detail!.feeCents)}` : "I'm going"}
            icon={going ? 'check' : 'user-plus'}
            tone={going ? 'secondary' : 'primary'}
            full
            height={52}
            enabled={!rsvpBusy && !(going && started)}
            accessibilityLabel={going
              ? `You are going to ${ev.title}. Press to change your mind.`
              : `Say you are going to ${ev.title}`}
            onPress={() => {
              if (going) { if (!started) setWithdrawing(true); return; }
              // The server says whether there is a checkout for this event:
              // a pending place with no open payment is settled by hand.
              setRsvpError(null);
              setRsvpBusy(true);
              void rsvpToEvent(ev.id, true)
                .then(async (outcome) => {
                  const open = outcome.payment === 'pending' ? await fetchAwaitingPayment(ev.id) : null;
                  if (open) setPaying(true);
                  else void s.toggleGoing(ev.id);
                })
                .catch((e) => setRsvpError(e instanceof Error ? e.message : 'Could not save your RSVP.'))
                .finally(() => setRsvpBusy(false));
            }}
          />
          {/* Only withdrawing asks. Saying yes to an event is yours alone to
              undo, but taking the place back reaches the organiser's headcount
              and cannot be put right by pressing again if it filled. */}
          <ConfirmSheet
            visible={withdrawing && !started}
            title="Not going any more?"
            body="Your place is given up and the organiser sees you are not coming."
            confirmLabel="I'm not going"
            confirmIcon="user-minus"
            onConfirm={() => { setWithdrawing(false); s.toggleGoing(ev.id); }}
            onCancel={() => setWithdrawing(false)}
          />
        </View>
      }
    >
      <View style={{ paddingHorizontal: 18 }}>
        {detail?.coverUrl ? (
          <Image source={{ uri: detail.coverUrl }} accessibilityIgnoresInvertColors
            accessibilityLabel={`${ev.title} cover`}
            style={{ width: '100%', height: 180, borderRadius: 18, backgroundColor: c.surface }}
            resizeMode="cover" />
        ) : (
          <StripedPlaceholder caption="" height={180} radius={18} />
        )}
        <Row gap={8} style={{ marginTop: 14, flexWrap: 'wrap', alignItems: 'center' }}>
          <MicroBadge label={ev.type} bg={isMeetup(ev) ? alpha(c.volt, 0.12) : alpha(c.amber, 0.2)} fg={isMeetup(ev) ? c.accent : c.amberText} />
          {/* Only worth saying when it is not the default. "Anyone" on every
              event is noise; "Invited only" is the whole point of the row. */}
          {detail && detail.privacy !== 'public' && (
            <MicroBadge
              label={detail.privacy === 'members' ? 'Members only' : 'Invited only'}
              bg={c.surface2} fg={c.txt2}
            />
          )}
          {(detail?.feeCents ?? 0) > 0 && (
            <MicroBadge label={feeLabel(detail!.feeCents)} bg={alpha(c.amber, 0.2)} fg={c.amberText} />
          )}
        </Row>
        <Text style={[t.pageTitle, { fontSize: 22, color: c.txt, marginTop: 10 }]}>{ev.title}</Text>
        <View style={{ gap: 12, marginTop: 16 }}>
          <Row gap={12}><Icon name="calendar" size={18} color={c.accent} /><Text style={[t.body, { color: c.soft }]}>{ev.whenLabel}</Text></Row>
          {detail?.mode === 'online' ? (
            <Row gap={12}>
              <Icon name="video" size={18} color={c.accent} />
              <Text style={[t.body, { color: c.soft, flex: 1 }]}>Online, on {ev.loc}</Text>
              {joinLink && <Button label="Join" icon="external-link" onPress={() => void Linking.openURL(joinLink)}
                accessibilityLabel={`Join on ${ev.loc}`} />}
            </Row>
          ) : (
            <Pressable accessibilityRole="link" accessibilityLabel={`${ev.loc}. Open in Google Maps`}
              onPress={() => void Linking.openURL(mapsUrl(ev.loc, detail?.placeId, detail?.address))}
              style={{ minHeight: 44, justifyContent: 'center' }}>
              <Row gap={12}>
                <Icon name="map-pin" size={18} color={c.accent} />
                <View style={{ flex: 1 }}>
                  <Text style={[t.body, { color: c.soft }]}>{ev.loc}</Text>
                  {detail?.address ? <Text style={[t.caption, { color: c.txt3 }]}>{detail.address}</Text> : null}
                  <Text style={[t.caption, { color: c.accent }]}>Open in Google Maps</Text>
                </View>
              </Row>
            </Pressable>
          )}
          <Row gap={12}><Icon name="user" size={18} color={c.accent} /><Text style={[t.body, { color: c.soft }]}>Hosted by {ev.host}</Text></Row>
          <Row gap={12}><Icon name="users" size={18} color={c.accent} /><Text style={[t.body, { color: c.soft }]}>{ev.attendees} going</Text></Row>
        </View>

        {!!detail?.description && (
          <Text style={[t.bodyLg, { color: c.soft, lineHeight: 22, marginTop: 16 }]}>
            {detail.description}
          </Text>
        )}

        {photos.length > 0 && (
          <Row style={{ flexWrap: 'wrap', gap: 10, marginTop: 16 }}>
            {photos.map((photo) => (
              <View key={photo.id} style={{
                flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 96, maxWidth: '32%',
                aspectRatio: 1, borderRadius: 12, overflow: 'hidden', backgroundColor: c.surface,
              }}>
                <Image source={{ uri: photo.url }} accessibilityIgnoresInvertColors
                  accessibilityLabel={photo.caption ?? `${ev.title} picture`}
                  style={{ width: '100%', height: '100%' }} resizeMode="cover" />
              </View>
            ))}
          </Row>
        )}
      </View>
    </OverlayScaffold>
  );
}

export function CreateEventOverlay() {
  const { c, t } = useTheme();
  const s = useStore();
  const blocked = isExplicit(s.newTitle) || isExplicit(s.newLoc);
  const named = s.newTitle.trim().length > 0 || s.newLoc.trim().length > 0;
  const problem = draftProblem(s.newTitle, s.newLoc, s.eventDraft);
  const canCreate = !problem && !blocked && s.writeBusy !== 'event-create' && s.canModerateCommunity(s.newSport);
  if (!s.canModerateCommunity(s.newSport)) return <EventSuggestionOverlay />;
  if (s.evtCreated) {
    return (
      <OverlayScaffold header={<OverlayHeader title="Create event" onBack={s.closeOverlay} />}>
        <SuccessBody title="Event created" body="Your meetup is live in the community. Members nearby can now RSVP." />
      </OverlayScaffold>
    );
  }
  return (
    <OverlayScaffold
      header={<OverlayHeader title="Create event" dirty={named} onBack={s.closeOverlay} />}
      bottomBar={<View style={{ padding: 16, backgroundColor: c.bg }}><VoltButton label={blocked ? 'Edit blocked content to continue' : problem ?? (s.writeBusy === 'event-create' ? 'Creating…' : 'Create event')} enabled={canCreate} onPress={s.submitEvent} /></View>}
    >
      <EventForm blocked={blocked} manager blockedCopy="Contains blocked content. Edit it to continue; nothing has been sent for review." />
    </OverlayScaffold>
  );
}

export function EventSuggestionOverlay() {
  const { c } = useTheme();
  const s = useStore();
  const blocked = isExplicit(s.newTitle) || isExplicit(s.newLoc);
  const problem = draftProblem(s.newTitle, s.newLoc, s.eventDraft);
  const canSend = !problem && !blocked && s.writeBusy !== 'event-suggestion';
  if (s.eventSuggested) {
    return (
      <OverlayScaffold header={<OverlayHeader title="Suggest event" onBack={s.closeOverlay} />}>
        <SuccessBody title="Suggestion sent" body="Admins and moderators can approve it for the community calendar." />
      </OverlayScaffold>
    );
  }
  return (
    <OverlayScaffold
      header={<OverlayHeader title="Suggest event" onBack={s.closeOverlay} />}
      bottomBar={<View style={{ padding: 16, backgroundColor: c.bg }}><VoltButton label={blocked ? 'Edit blocked content to continue' : problem ?? (s.writeBusy === 'event-suggestion' ? 'Sending…' : 'Send suggestion')} enabled={canSend} onPress={s.submitEventSuggestion} /></View>}
    >
      <EventForm blocked={blocked} blockedCopy="Contains blocked content. Edit it to continue; nothing has been sent for review." />
    </OverlayScaffold>
  );
}

// Starting a community.
//
// The same form the settings screen shows, not a cut-down one. It used to ask
// for a name and nothing else, so you made the community and then had to go
// and find the settings to say what sport it was about, who could join and what
// it was for -- and most never did, which is why the list filled with crews
// that were a name and a blank description.
//
// The picture and the gallery are the two things that genuinely cannot be set
// here: both upload into storage under the community's own uuid and the bucket
// policy checks you administer it, so the row has to exist first. That is why
// the success step goes on to the settings screen rather than stopping.
export function StartCommunityOverlay() {
  const { c, t } = useTheme();
  const s = useStore();
  const draft = s.commDraft;
  const blocked = isExplicit(draft.name) || isExplicit(draft.about);
  const canCreate = draft.name.trim().length > 0 && !blocked;
  const busy = s.writeBusy === 'community-create';

  if (s.commCreated) {
    return (
      <OverlayScaffold
        header={<OverlayHeader title="Start community" onBack={() => s.replaceOverlay('communityProfile', { communityId: s.communityId })} />}
        bottomBar={(
          <View style={{ padding: 16, backgroundColor: c.bg, gap: 10 }}>
            <VoltButton
              label="Add a picture and a gallery"
              icon="image"
              onPress={() => { s.replaceOverlay('communityProfile', { communityId: s.communityId }); s.openEditCommunity(); }}
            />
            <Button label="Not now" full onPress={() => s.replaceOverlay('communityProfile', { communityId: s.communityId })} />
          </View>
        )}
      >
        <SuccessBody
          title="Community created"
          body={'You are the owner, and everything you filled in is saved. '
            + 'The one thing left is the pictures — those need the community to exist first, '
            + 'which it now does.'}
        />
      </OverlayScaffold>
    );
  }

  return (
    <OverlayScaffold
      header={<OverlayHeader title="Start community" subtitle="You will be its owner" dirty={draft.name.trim() !== '' || draft.about.trim() !== ''} onBack={s.closeOverlay} />}
      bottomBar={(
        <View style={{ padding: 16, backgroundColor: c.bg }}>
          <VoltButton
            icon="users"
            busy={busy}
            busyLabel="Creating…"
            label={blocked
              ? 'Edit blocked content to continue'
              : canCreate ? 'Create community' : 'Name it first'}
            enabled={canCreate && !busy}
            onPress={s.submitCommunity}
          />
        </View>
      )}
    >
      <View style={{ paddingHorizontal: 18, gap: 8, paddingBottom: 24 }}>
        <CommunityFields
          value={draft}
          busy={busy}
          onChange={(next) => s.set('commDraft', next)}
        />
        <Text style={[t.caption, { color: c.txt3, marginTop: 14 }]}>
          A picture and the five-photo gallery come next, once the community exists.
        </Text>
        {/* The official-entity form is deliberately not offered. Creating a
            community above is real -- it writes to the server -- but that form
            only appends to the in-memory store, so the application is lost on
            restart and no admin ever receives it. Better to offer one door that
            works than two where the second quietly discards the application.
            Restore this link once official requests have a table and a queue. */}
      </View>
    </OverlayScaffold>
  );
}

// Asking for a sport or hobby that is not listed.
//
// A name and nothing else. Where it belongs -- sport or hobby, and which
// category -- is decided by the AI engine when the request is filed, so the
// member is never asked to sort it. If the engine cannot run, it lands under
// Other and the admin who approves it places it.
export function RequestOverlay() {
  const { c } = useTheme();
  const s = useStore();
  const blocked = isExplicit(s.reqName);
  const canSend = s.reqName.trim().length > 0 && !blocked && s.writeBusy !== 'sport-request';

  if (s.reqSent) {
    return (
      <OverlayScaffold header={<OverlayHeader title="Request a sport" onBack={s.closeOverlay} />}>
        <SuccessBody
          title="Request sent"
          body={s.reqPlaced
            ? `It is in the admin review queue, under ${s.reqPlaced}.`
            : 'It is being sorted into a category, then it goes to the admins.'}
        />
      </OverlayScaffold>
    );
  }
  return (
    <OverlayScaffold
      header={<OverlayHeader title="Request a sport" onBack={s.closeOverlay} />}
      bottomBar={<View style={{ padding: 16, backgroundColor: c.bg }}><VoltButton
        label={canSend || !s.reqName.trim() ? (s.reqName.trim() ? 'Send request to admins' : 'Name it first') : 'Edit blocked content to continue'}
        busy={s.writeBusy === 'sport-request'} busyLabel="Sending…"
        enabled={canSend} onPress={s.submitRequest} /></View>}
    >
      <View style={{ paddingHorizontal: 18, gap: 11 }}>
        <SectionHeading>Name</SectionHeading>
        <Field value={s.reqName} onChange={(v) => s.set('reqName', v)} placeholder="Padel, Salsa, Bouldering..." />
      </View>
    </OverlayScaffold>
  );
}

function EventForm({ blocked, blockedCopy, manager = false }: { blocked: boolean; blockedCopy: string; manager?: boolean }) {
  const { c, t } = useTheme();
  const s = useStore();
  const d = s.eventDraft;
  const edit = (change: Partial<EventDraft>) => s.set('eventDraft', { ...useStore.getState().eventDraft, ...change });
  const [picking, setPicking] = useState(false);
  const otherPlatform = d.platform !== '' && !PLATFORMS.includes(d.platform);
  const [typingOther, setTypingOther] = useState(otherPlatform);
  return (
    <View style={{ paddingHorizontal: 18 }}>
      <SectionHeading style={{ marginBottom: 11 }}>Type</SectionHeading>
      <Segmented options={[{ key: 'Meetup', label: 'Meetup' }, { key: 'Event', label: 'Event' }]} selected={s.newType} onSelect={(k) => s.set('newType', k)} fontSize={13} pad={9} />

      <SectionHeading style={{ marginTop: 22, marginBottom: 11 }}>Title</SectionHeading>
      <Field value={s.newTitle} onChange={(v) => s.set('newTitle', v)} placeholder="Saturday long run..." label="Title" />

      <SectionHeading style={{ marginTop: 22, marginBottom: 11 }}>Day</SectionHeading>
      <Button label={d.date ? dayLabel(d.date) : 'Choose a day'} icon="calendar" full onPress={() => setPicking(true)}
        accessibilityLabel={d.date ? `Day: ${dayLabel(d.date)}. Change it` : 'Choose a day'} />
      <DatePickerSheet visible={picking} title="Which day?" confirmLabel="Use this day"
        onClose={() => setPicking(false)} onConfirm={(date) => { edit({ date }); setPicking(false); }} />

      <SectionHeading style={{ marginTop: 22, marginBottom: 11 }}>Time</SectionHeading>
      <Row style={{ flexWrap: 'wrap' }} gap={8}>
        {D.slotDefs.map((slot) => <Chip key={slot} label={slot} active={d.time === slot} onPress={() => edit({ time: slot })} />)}
      </Row>
      <Text style={[t.caption, { color: c.txt3, marginTop: 6 }]}>Beirut time.</Text>

      <SectionHeading style={{ marginTop: 22, marginBottom: 11 }}>Where</SectionHeading>
      <Segmented options={[{ key: 'onsite', label: 'On site' }, { key: 'online', label: 'Online' }]} selected={d.mode}
        onSelect={(k) => edit({ mode: k as EventDraft['mode'] })} fontSize={13} pad={9} />
      <View style={{ marginTop: 12 }}>
        {d.mode === 'onsite' ? (
          <PlaceField value={s.newLoc} address={d.address} chosen={!!d.placeId}
            onType={(v) => { s.set('newLoc', v); if (useStore.getState().eventDraft.placeId) edit({ placeId: null, address: null }); }}
            onChoose={(place, address) => { s.set('newLoc', place.name); edit({ placeId: place.id, address: address ?? place.address }); }} />
        ) : (
          <View style={{ gap: 10 }}>
            <Text style={[t.caption, { color: c.txt2 }]}>Which platform?</Text>
            <Row style={{ flexWrap: 'wrap' }} gap={8}>
              {PLATFORMS.map((name) => (
                <Chip key={name} label={name} active={!typingOther && d.platform === name}
                  onPress={() => { setTypingOther(false); edit({ platform: name }); }} />
              ))}
              <Chip label="Other" active={typingOther} onPress={() => { setTypingOther(true); edit({ platform: '' }); }} />
            </Row>
            {typingOther && <Field value={d.platform} onChange={(v) => edit({ platform: v })} placeholder="Name of the platform" label="Platform" />}
            {manager && (
              <>
                <Field value={d.link} onChange={(v) => edit({ link: v })} placeholder="https://… (optional)" label="Join link" />
                <Text style={[t.caption, { color: c.txt3 }]}>Only people going, and the people running the community, see the link.</Text>
              </>
            )}
          </View>
        )}
      </View>

      {manager && (
        <>
          <SectionHeading style={{ marginTop: 22, marginBottom: 11 }}>Who can see it</SectionHeading>
          <Row style={{ flexWrap: 'wrap' }} gap={8}>
            {PRIVACY_CHOICES.map((choice) => (
              <Chip key={choice.key} label={choice.label} active={d.privacy === choice.key} onPress={() => edit({ privacy: choice.key })} />
            ))}
          </Row>
          <Text style={[t.caption, { color: c.txt3, marginTop: 6 }]}>
            {PRIVACY_CHOICES.find((choice) => choice.key === d.privacy)?.blurb
              ?? 'Not chosen: members only in a closed community, anyone in an open one.'}
          </Text>
        </>
      )}
      {blocked && <Text style={[t.caption, { color: c.danger, marginTop: 8 }]}>{blockedCopy}</Text>}
    </View>
  );
}

/** "Sat 4 Jan" for a yyyy-mm-dd day. */
function dayLabel(key: string) {
  const [year, month, day] = key.split('-').map(Number);
  return new Date(year, month - 1, day).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
}

/** Typed text, with Google's places offered underneath when search is set up.
 *  Without it, or when it fails, the typed text is the place, as before. */
function PlaceField({ value, address, chosen, onType, onChoose }: {
  value: string; address: string | null; chosen: boolean;
  onType: (v: string) => void; onChoose: (place: PlaceSuggestion, address: string | null) => void;
}) {
  const { c, t } = useTheme();
  // One Google session per form: the searches and the final pick bill as one.
  const [session] = useState(() => `${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const [results, setResults] = useState<PlaceSuggestion[]>([]);
  useEffect(() => {
    if (chosen || value.trim().length < 3) { setResults([]); return; }
    let live = true;
    const timer = setTimeout(() => {
      void searchPlaces(value.trim(), session).then((found) => { if (live) setResults(found ?? []); });
    }, 350);
    return () => { live = false; clearTimeout(timer); };
  }, [value, chosen, session]);
  return (
    <View style={{ gap: 8 }}>
      <Field value={value} onChange={onType} placeholder="Corniche, Beirut..." label="Place" />
      {chosen && address ? <Text style={[t.caption, { color: c.txt2 }]}>{address}</Text> : null}
      {results.map((place) => (
        <Card key={place.id} style={{ padding: 12, minHeight: 44 }}
          onPress={async () => { setResults([]); onChoose(place, await placeAddress(place.id, session)); }}>
          <Text style={[t.name, { color: c.txt }]}>{place.name}</Text>
          {place.address ? <Text style={[t.caption, { color: c.txt3 }]}>{place.address}</Text> : null}
        </Card>
      ))}
    </View>
  );
}

function SuccessBody({ title, body, tone = 'done' }: {
  title: string;
  body: string;
  tone?: 'done' | 'refused';
}) {
  const { c, t } = useTheme();
  const refused = tone === 'refused';
  return (
    <View style={{ paddingHorizontal: 18, alignItems: 'center', paddingTop: 70 }}>
      <View style={{ width: 74, height: 74, borderRadius: 999,
        backgroundColor: refused ? 'transparent' : c.volt,
        borderColor: refused ? c.line : 'transparent', borderWidth: refused ? 2 : 0,
        alignItems: 'center', justifyContent: 'center' }}>
        <Icon name={refused ? 'lock' : 'check'} size={34} color={refused ? c.txt3 : c.ink} />
      </View>
      <Text style={[t.overlayTitle, { fontSize: 24, color: c.txt, marginTop: 18 }]}>{title}</Text>
      <Text style={[t.bodyLg, { color: c.txt2, marginTop: 8, textAlign: 'center' }]}>{body}</Text>
    </View>
  );
}
