import React, { useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { CertificateTile, CertificateViewer, TILE_GAP } from '../components/Certificates';
import { SocialRow } from '../components/SocialLinks';
import { ConfirmIconButton } from '../components/ItemMenu';
import { MissingSubject, OverlayHeader, OverlayScaffold } from '../components/Overlay';
import {
  Avatar, Button, Card, ConfirmSheet, Icon, IconButton, Row, SectionHeading, Stars, VoltButton,
} from '../components/ui';
import { coachPackageOptions, initials, personMeta } from '../state/models';
import { Certification, fetchCertifications } from '../lib/coaching';
import { fetchSocialHandles, hasAnyHandle, NO_SOCIALS, SocialHandles } from '../lib/socialLinks';
import { blackoutLabel, DayGroup, fetchBlackouts, groupWeek, periodLabel } from '../lib/availability';
import { fetchCoachAvailability } from '../lib/queries';
import { startConversation } from '../lib/chat';
import { share } from '../lib/links';
import { analyticsErrorCode, track } from '../lib/analytics';
import { stillHere, useOnReturn, useStore } from '../state/store';
import { alpha, useTheme } from '../theme';

export function PersonOverlay() {
  const { c, t } = useTheme();
  const s = useStore();
  const [messaging, setMessaging] = useState(false);
  const [copied, setCopied] = useState(false);
  const [blocking, setBlocking] = useState(false);

  // The people list is a browsing list, not a directory: it is sorted and
  // filtered for Discover, it is empty until a Discover tab has been opened,
  // and `withoutMe` takes you out of it on purpose. Anything that opens a
  // profile by id from somewhere else -- a community member, your own Profile
  // card -- therefore found nothing here and got "no longer available" for
  // somebody who plainly exists. The OverlayStack reads the one row for every
  // screen about a person, and the store keeps it, so booking, training with
  // or reporting them finds them too.
  const p = s.personById(s.openId);

  // EVERY hook runs before the missing-person return below. Root replaces the
  // people list on refresh, so `p` can go from defined to undefined while this
  // overlay is open; a hook after the early return changes the hook count
  // between renders and React throws, dropping the whole app to the error
  // screen. BookingOverlay was fixed for exactly this and carries the same note.
  //
  // Credentials are extra detail, not the profile itself: a failed read leaves
  // the section absent rather than taking the whole profile down.
  const [certs, setCerts] = useState<Certification[]>([]);
  const [viewingCert, setViewingCert] = useState<Certification | null>(null);
  const [socials, setSocials] = useState<SocialHandles>(NO_SOCIALS);
  // `null` is "not set", which the booking RPC treats as open -- so an empty
  // array and a null week mean different things and must not be conflated.
  const [hours, setHours] = useState<DayGroup[] | null>(null);
  const [daysOff, setDaysOff] = useState<string[]>([]);
  const coachId = p?.isCoach ? p.id : null;
  const [visit, setVisit] = useState(0);
  useOnReturn(() => setVisit(visit + 1));
  useEffect(() => {
    if (!coachId) { setCerts([]); setHours(null); setDaysOff([]); return; }
    let active = true;
    fetchCertifications(coachId)
      .then((rows) => { if (active) setCerts(rows); })
      .catch(() => { if (active) setCerts([]); });
    // Three independent reads. A schedule that fails to load must not blank the
    // certificates, and neither must take the profile down -- the parts of a
    // profile are not each other's preconditions.
    fetchCoachAvailability(coachId)
      .then((got) => { if (active) setHours(got ? groupWeek(got.week, got.notes) : null); })
      .catch(() => { if (active) setHours(null); });
    fetchBlackouts(coachId)
      .then((dates) => { if (active) setDaysOff(dates); })
      .catch(() => { if (active) setDaysOff([]); });
    return () => { active = false; };
  }, [coachId, visit]);

  // Everyone has these, not only coaches, so this one is keyed on the person
  // rather than on coachId -- and it fails to nothing for the same reason the
  // three above do.
  const personId = p?.id ?? null;
  useEffect(() => {
    if (!personId) { setSocials(NO_SOCIALS); return; }
    let active = true;
    fetchSocialHandles(personId)
      .then((found) => { if (active) setSocials(found); })
      .catch(() => { if (active) setSocials(NO_SOCIALS); });
    return () => { active = false; };
  }, [personId, visit]);

  if (!p) {
    return (
      <MissingSubject
        title="Profile"
        message="This profile is no longer available."
        onBack={s.closeOverlay}
      />
    );
  }

  // Your own profile, opened from the Profile tab. Same page everybody else
  // sees -- that is the point of it -- minus the half that only makes sense
  // pointed at somebody else: you cannot message, follow, book, report or
  // block yourself, and the database refuses all five anyway.
  const self = p.id === s.authUserId;

  // start_conversation reuses an existing thread, so tapping twice is safe.
  const message = async () => {
    setMessaging(true);
    const here = stillHere();
    try {
      const chat = await startConversation(p.id);
      // They may have closed this page while it was asking.
      if (here()) s.openChat(chat);
      track('conversation_started_from_profile');
    } catch (error) {
      track('write_failed', { error_code: analyticsErrorCode(error) });
      s.set('writeError', error instanceof Error ? error.message : 'Could not open that conversation.');
    } finally {
      setMessaging(false);
    }
  };
  const blocked = s.blockedIds.includes(p.id);
  const following = s.followedIds.includes(p.id);
  const packageOptions = coachPackageOptions(p);
  const shareButton = (
    <IconButton
      icon="share-2"
      accessibilityLabel={copied ? 'Link copied' : `Share ${self ? 'your' : `${p.name}'s`} profile`}
      onPress={() => {
        void share('person', p.id, p.name).then((how) => setCopied(how === 'copied')).catch(() => {});
      }}
    />
  );
  const metrics = (p.isCoach
    ? [[Number(p.sessions) > 0 ? p.sessions : '', 'Sessions'], [p.reply === 'Not provided' ? '' : p.reply, 'Replies']]
    : [[p.level, 'Level']]
  ).filter(([value]) => value.trim());
  return (
    <OverlayScaffold
      header={<OverlayHeader
        title={self ? 'Your profile' : p.isCoach ? 'Coach' : 'Training partner'}
        onBack={s.closeOverlay}
        trailing={self ? (
        <Row gap={14} style={{ alignItems: 'center' }}>
          {shareButton}
          <IconButton
            icon="edit-2"
            accessibilityLabel="Edit your profile"
            onPress={() => s.set('overlay', 'editProfile')}
          />
        </Row>
        ) : (
        <Row gap={14} style={{ alignItems: 'center' }}>
          {shareButton}
          {/* Blocking someone removes the follow server-side, so offering to
              follow them here would be offering something the database
              refuses. */}
          {/* Bare 22pt glyphs before this, 14pt apart: the two controls people
              press most on a profile were half the 44pt floor. */}
          {/* Only the leaving direction asks. Following costs nothing and the
              next press undoes it; dropping someone is the half nobody
              notices until their sessions have stopped arriving. */}
          {!blocked && (following ? (
            <ConfirmIconButton
              icon="user-check"
              accessibilityLabel={`Stop following ${p.name}`}
              size={18}
              color={c.accent}
              busy={s.writeBusy === `follow:${p.id}`}
              confirm={{
                title: `Stop following ${p.name}?`,
                body: 'You will not be told when they add an event. You can follow them again any time.',
                confirmLabel: 'Stop following',
              }}
              onPress={() => void s.toggleFollow(p.id)}
            />
          ) : (
            <IconButton
              icon="user-plus"
              accessibilityLabel={`Follow ${p.name}`}
              enabled={s.writeBusy !== `follow:${p.id}`}
              onPress={() => void s.toggleFollow(p.id)}
            />
          ))}
          {!blocked && <IconButton
            icon="message-square"
            accessibilityLabel={`Message ${p.name}`}
            enabled={!messaging}
            onPress={message}
          />}
        </Row>
        )} />}
      bottomBar={self || blocked ? undefined : (
        <View style={{ backgroundColor: c.bg, borderTopColor: c.line, borderTopWidth: 1, padding: 16 }}>
          {/* No price on the Book button. It quoted the per-session rate, which
              is only one of the things a session can cost -- a package makes it
              cheaper, and the booking screen is where that is chosen. A figure
              here is a promise the next screen may not keep. */}
          {p.isCoach ? (
            <VoltButton label="Book a session" onPress={s.openBooking} />
          ) : (
            <View style={{ gap: 10 }}>
              <VoltButton
                label="Ask to train together"
                onPress={() => s.set('overlay', 'partnerSession')}
              />
              <Button
                label="Or send a message first"
                icon="message-circle"
                full
                busy={messaging}
                busyLabel="Opening…"
                accessibilityLabel={`Message ${p.name}`}
                onPress={message}
              />
            </View>
          )}
        </View>
      )}
    >
      <View style={{ paddingHorizontal: 18 }}>
        <Row gap={14}>
          <Avatar initials={initials(p.name)} avatarUrl={p.avatarUrl} size={72} radius={20} fontSize={24} />
          <View style={{ flex: 1 }}>
            <Text style={[t.overlayTitle, { color: c.txt }]}>{p.name}</Text>
            <Text style={[t.bodySm, { color: c.txt2, marginTop: 3 }]}>{personMeta(p)}</Text>
            {p.isCoach && p.reviews > 0 && <Row gap={5} style={{ marginTop: 5 }}>
              <Stars value={1} />
              <Text style={[t.labelSm, { color: c.txt }]}>{p.rating.toFixed(1)}</Text>
              <Text style={[t.caption, { color: c.txt3 }]}>({p.reviews} {p.reviews === 1 ? 'review' : 'reviews'})</Text>
            </Row>}
          </View>
        </Row>

        {metrics.length > 0 && <Row style={{ marginTop: 18 }} gap={10}>
          {metrics.map(([value, label]) => (
            <Card key={label} style={{ flex: 1, padding: 14, alignItems: 'center' }}>
              <Text style={[t.priceSm, { color: c.accent }]}>{value}</Text>
              <Text style={[t.caption, { color: c.txt2, marginTop: 2 }]}>{label}</Text>
            </Card>
          ))}
        </Row>}

        {p.bio.trim().length > 0 && <>
          <SectionHeading style={{ marginTop: 22, marginBottom: 11 }}>About</SectionHeading>
          <Text style={[t.bodyLg, { color: c.soft, lineHeight: 22 }]}>{p.bio}</Text>
        </>}

        {/* Under the bio, where the rest of "who is this" already is. */}
        {hasAnyHandle(socials) && <>
          <SectionHeading style={{ marginTop: 22, marginBottom: 11 }}>{self ? 'Find you on' : 'Find them on'}</SectionHeading>
          <SocialRow handles={socials} name={p.name} />
        </>}

        {/* Two lists, two headings. They used to be one, so a swimming coach
            who plays chess advertised chess coaching. The first pill is the
            subject they lead with, which is also what Discover filters on. */}
        {p.isCoach && (p.teaches?.length ?? 0) > 0 && (
          <TagRow heading="Teaches" tags={p.teaches ?? []} accent />
        )}
        {p.isCoach
          ? (p.plays?.length ?? 0) > 0 && <TagRow heading="Also plays" tags={p.plays ?? []} />
          : p.tags.length > 0 && <TagRow heading="Looking for" tags={p.tags} />}

        {p.isCoach && hours !== null && hours.length > 0 && <>
          <SectionHeading style={{ marginTop: 22, marginBottom: 11 }}>{self ? 'When you coach' : 'When they coach'}</SectionHeading>
          <Card style={{ padding: 14, gap: 10 }}>
            {hours.map((group) => (
              <Row key={group.days.join('-')} gap={12} style={{ alignItems: 'flex-start' }}>
                <Text style={[t.labelSm, { color: c.txt, width: 118 }]}>{dayRangeLabel(group.days)}</Text>
                <View style={{ flex: 1 }}>
                  {group.periods.map((period) => (
                    <View key={`${period.startsAt}-${period.endsAt}`} style={{ marginBottom: period.note ? 6 : 0 }}>
                      <Text style={[t.bodySm, { color: c.accent }]}>{periodLabel(period)}</Text>
                      {/* What the coach said about these particular hours --
                          "Juniors only", "Outdoor". Worth reading before you
                          book, so it sits with the time and not in the bio. */}
                      {period.note && (
                        <Text style={[t.caption, { color: c.txt2 }]}>{period.note}</Text>
                      )}
                    </View>
                  ))}
                </View>
              </Row>
            ))}
            {/* The next few only. A coach with a month booked out would push
                everything below this off the screen. */}
            {daysOff.length > 0 && (
              <Text style={[t.caption, { color: c.txt3, marginTop: 2 }]}>
                Away {daysOff.slice(0, 3).map(blackoutLabel).join(', ')}
                {daysOff.length > 3 ? ` and ${daysOff.length - 3} more` : ''}
              </Text>
            )}
          </Card>
        </>}

        {p.isCoach && certs.length > 0 && <>
          <SectionHeading style={{ marginTop: 22, marginBottom: 11 }}>Certificates</SectionHeading>
          {/* The same three-to-a-row grid the coach edits in, not a second
              layout of the same certificates. One of these full width was a
              page of scrolling for a credential you read at a glance, and it
              showed one coach's paperwork bigger than their own profile.
              Tapping a tile opens it full size, exactly as it does in the
              editor -- a visitor just cannot delete one. */}
          <Row style={{ flexWrap: 'wrap', gap: TILE_GAP }}>
            {certs.map((cert) => (
              <CertificateTile key={cert.id} cert={cert} onOpen={() => setViewingCert(cert)} />
            ))}
          </Row>
          <CertificateViewer cert={viewingCert} onClose={() => setViewingCert(null)} />
        </>}

        {p.isCoach && (
          <>
            <SectionHeading style={{ marginTop: 22, marginBottom: 11 }}>Packages</SectionHeading>
            <View style={{ gap: 10 }}>
              {packageOptions.map((pkg) => (
                <Card key={pkg.packageId ?? pkg.name} style={{ padding: 14 }}>
                  <Row style={{ justifyContent: 'space-between' }}>
                    {/* Takes the room the price leaves, so a long note wraps
                        instead of pushing the price off the card. */}
                    <View style={{ flex: 1, paddingRight: 10 }}>
                      <Text style={[t.name, { color: c.txt }]}>{pkg.name}</Text>
                      <Text style={[t.bodySm, { color: c.txt2, marginTop: 1 }]}>{pkg.note}</Text>
                    </View>
                    {/* Same reason as the Discover card: a coach who has not
                        set a rate is not offering to work for nothing. */}
                    {Number(pkg.price) > 0 ? (
                      <Text style={[t.price, { color: c.accent }]}>${pkg.price}</Text>
                    ) : (
                      <Text style={[t.bodySm, { color: c.txt3 }]}>Ask</Text>
                    )}
                  </Row>
                </Card>
              ))}
            </View>
          </>
        )}

        {!self && <>
        {/* Safety.
            Both stores require an app carrying user-generated content to offer
            a way to report and a way to block. Reporting already existed but
            nothing opened it, so neither was reachable before this. */}
        <SectionHeading style={{ marginTop: 26, marginBottom: 11 }}>Safety</SectionHeading>
        <Row gap={10}>
          <Button label="Report" icon="flag" tone="danger" height={46} style={{ flex: 1 }}
            accessibilityLabel={`Report ${p.name}`}
            onPress={() => s.set('overlay', 'report')} />
          {/* Only blocking asks. It cuts the follow both ways and the other
              person is never told, so a mis-tap is a change neither of you
              can see; unblocking only hands back what was taken. */}
          <Pressable
            onPress={() => (blocked ? void s.toggleBlock(p.id) : setBlocking(true))}
            disabled={s.writeBusy === 'block'}
            accessibilityRole="button"
            accessibilityLabel={`${blocked ? 'Unblock' : 'Block'} ${p.name}`}
            accessibilityState={{ disabled: s.writeBusy === 'block' }}
            style={{ flex: 1, minHeight: 46, borderRadius: 14, borderColor: blocked ? c.line : c.danger, borderWidth: 1, alignItems: 'center', justifyContent: 'center', opacity: s.writeBusy === 'block' ? 0.5 : 1 }}
          >
            <Text style={[t.labelSm, { color: blocked ? c.txt2 : c.danger }]}>
              {s.writeBusy === 'block' ? 'Saving...' : blocked ? 'Unblock' : 'Block'}
            </Text>
          </Pressable>
        </Row>
        <ConfirmSheet
          visible={blocking}
          title={`Block ${p.name}?`}
          body="They will not be able to message you or book you, and you will stop following each other. You can undo this in Profile, Blocked people."
          confirmLabel="Block them"
          confirmIcon="slash"
          busy={s.writeBusy === 'block'}
          onConfirm={() => { setBlocking(false); void s.toggleBlock(p.id); }}
          onCancel={() => setBlocking(false)}
        />
        {blocked && (
          <Text style={[t.caption, { color: c.txt3, marginTop: 8 }]}>
            Blocked. Neither of you can message the other, and they are not told.
          </Text>
        )}
        </>}

      </View>
    </OverlayScaffold>
  );
}

// A heading and its pills.
//
// `accent` marks the list that is a claim rather than a fact about someone:
// what a coach teaches is what you would book them for, so it should not look
// the same as what they happen to play at weekends.
function TagRow({ heading, tags, accent = false }: { heading: string; tags: string[]; accent?: boolean }) {
  const { c, t } = useTheme();
  return (
    <>
      <SectionHeading style={{ marginTop: 22, marginBottom: 11 }}>{heading}</SectionHeading>
      <Row style={{ flexWrap: 'wrap' }} gap={8}>
        {tags.map((tag) => (
          <View key={tag} style={{ borderRadius: 999,
            backgroundColor: accent ? alpha(c.volt, 0.12) : c.surface,
            borderColor: accent ? alpha(c.volt, 0.45) : c.line,
            borderWidth: 1, paddingHorizontal: 13, paddingVertical: 8 }}>
            <Text style={[t.labelSm, { color: accent ? c.accent : c.strong }]}>{tag}</Text>
          </View>
        ))}
      </Row>
    </>
  );
}

// "Mon – Fri", short because it sits in a fixed column beside the hours.
const SHORT_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function dayRangeLabel(days: number[]): string {
  if (days.length === 1) return SHORT_DAYS[days[0]];
  return `${SHORT_DAYS[days[0]]} – ${SHORT_DAYS[days[days.length - 1]]}`;
}
