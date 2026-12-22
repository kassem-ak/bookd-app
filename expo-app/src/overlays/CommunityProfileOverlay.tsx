import React, { useEffect, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MissingSubject, OverlayHeader } from '../components/Overlay';
import { ScrollAwareFab, useScrollAwareFab } from '../components/ScrollAwareFab';
import {
  Avatar, Button, Card, Icon, IconButton, MicroBadge, Row, SectionHeading,
} from '../components/ui';
import { PhotoStrip } from '../components/PhotoStrip';
import { SocialRow } from '../components/SocialLinks';
import { CommunityDetail, fetchCommunity, fetchPhotos, Photo } from '../lib/communities';
import { hasAnyHandle } from '../lib/socialLinks';
import { useSports } from '../components/useSports';
import { declineSuggestion } from '../lib/events';
import { EventSuggestion, isMeetup } from '../state/models';
import { useOnReturn, useStore } from '../state/store';
import { alpha, useTheme } from '../theme';


export function CommunityProfileOverlay() {
  const { c, t } = useTheme();
  const insets = useSafeAreaInsets();
  const s = useStore();
  const cm = s.communityById(s.communityId);
  const events = s.allEvents().filter((e) => e.communityId === cm?.id);
  const canManage = s.canModerateCommunity(cm?.id);
  // Membership, not management: an ordinary member sees the people and the
  // thread, and somebody who has not joined sees neither.
  const joined = !!cm && s.joinedCommunities.includes(cm.id);
  const pending = !!cm && s.pendingCommunities.includes(cm.id);
  const joining = !!cm && s.writeBusy === `community:${cm.id}`;
  // What the server lets me read: managers see every suggestion, members their own.
  const suggestions = s.eventSuggestions.filter((item) => item.communityId === cm?.id && item.status === 'PENDING');
  const [declining, setDeclining] = useState<string | null>(null);
  const decline = (id: string) => void (async () => {
    if (declining) return;
    setDeclining(id);
    try {
      await declineSuggestion(id);
      useStore.setState((state) => ({ eventSuggestions: state.eventSuggestions.filter((item) => item.id !== id) }));
    } catch (e) {
      s.set('writeError', e instanceof Error ? e.message : 'Could not decline that suggestion.');
    } finally { setDeclining(null); }
  })();

  const [shownEvents, setShownEvents] = useState(3);
  const { anim, onScroll, visible } = useScrollAwareFab();

  // The parts a community gained after the store's Community shape was
  // written: its picture, what it is about, who may walk in, its gallery and
  // its accounts. Read here rather than widened into the list query, so a
  // failure costs this section and not the whole Communities tab.
  const [detail, setDetail] = useState<CommunityDetail | null>(null);
  const [photos, setPhotos] = useState<Photo[]>([]);
  const { sports } = useSports();
  const detailId = cm?.id ?? null;
  const [visit, setVisit] = useState(0);
  useOnReturn(() => setVisit(visit + 1));
  useEffect(() => {
    if (!detailId) { setDetail(null); setPhotos([]); return; }
    let active = true;
    // The gallery is keyed by the community's uuid, and `detailId` is the slug
    // the store holds -- so it has to wait for the row that carries the real
    // one. Fired in parallel it asked for photos of "freedive" and got a uuid
    // cast error instead of a gallery.
    void (async () => {
      const found = await fetchCommunity(detailId).catch(() => null);
      if (!active) return;
      setDetail(found);
      if (!found) { setPhotos([]); return; }
      const gallery = await fetchPhotos(found.id).catch(() => [] as Photo[]);
      if (active) setPhotos(gallery);
    })();
    return () => { active = false; };
  }, [detailId, visit]);


  // After the hooks so hook order is stable: a community id that is not in the
  // fetched list used to resolve to an invented sample community.
  if (!cm) return <MissingSubject title="Community" message="This community is no longer listed." onBack={s.closeOverlay} />;

  return (
    <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: c.bg }}>
      <View style={{ paddingTop: insets.top }}>
        {/* `detail.name` is this community as it is now; `cm.sport` is the
            Communities list as it was when that tab last loaded. After a
            rename the two disagree, and the stale one was winning. */}
        <OverlayHeader title={detail?.name || cm.sport} onBack={s.closeOverlay}
          // The edit control was threaded between the community name and its
          // verified tick, inside the identity line. A screen's own action
          // belongs in its header, not in the middle of its title.
          trailing={canManage ? (
            <IconButton icon="edit-2" accessibilityLabel="Edit community details"
              onPress={() => s.openEditCommunity()} />
          ) : undefined} />
      </View>

      <ScrollView
        contentContainerStyle={{ paddingBottom: insets.bottom + 30 }}
        onScroll={onScroll}
        scrollEventThrottle={16}
      >
        {/* identity block */}
        <View style={{ paddingHorizontal: 18 }}>
          <Card style={{ marginTop: 12, padding: 15 }}>
            <Row gap={12} style={{ alignItems: 'flex-start' }}>
              <Avatar initials={cm.code} avatarUrl={detail?.avatarUrl} size={58} radius={17}
                bg={cm.tint} fontSize={18} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <Row gap={8} style={{ alignItems: 'flex-start' }}>
                  <Text style={[t.overlayTitle, { color: c.txt, flex: 1 }]}>
                    {detail?.name || cm.sport}
                  </Text>
                  {/* Verified check belongs to official communities only — it
                      was rendering unconditionally, next to a missing badge. */}
                  {cm.official && <Icon name="check-circle" size={17} color={c.accent} />}
                </Row>
                <Row gap={8} style={{ marginTop: 6, flexWrap: 'wrap' }}>
                  {cm.official && <MicroBadge label="Official Federation" bg={alpha(c.volt, 0.12)} fg={c.accent} />}
                  {/* Worth saying before somebody presses Join and gets a wait
                      instead of a welcome. */}
                  {detail?.privacy === 'closed' && (
                    <MicroBadge label="Closed" bg={c.surface2} fg={c.txt2} />
                  )}
                  <Text style={[t.labelSm, { color: c.soft }]}>{cm.members} Members</Text>
                </Row>
                {/* What this community is actually about, once an admin has
                    said. The old line repeated the community's own name back
                    at the reader. */}
                <Text style={[t.bodySm, { color: c.txt2, marginTop: 4 }]}>
                  {sports?.find((sport) => sport.id === detail?.sportId)?.name ?? 'No sport set yet'}
                </Text>
              </View>
            </Row>

            <Text style={[t.caption, { color: c.txt3, marginTop: 13, letterSpacing: 0.4 }]}>About</Text>
            <Text style={[t.bodySm, { color: c.soft, marginTop: 3, lineHeight: 20 }]}>
              {detail?.about || cm.about}
            </Text>

            {detail && hasAnyHandle(detail.socials) && (
              <View style={{ marginTop: 13 }}>
                <SocialRow handles={detail.socials} name={detail.name || cm.sport} />
              </View>
            )}
          </Card>

          {/* Members and the thread, side by side under the identity block --
              the two things a member of this community came here for. Neither
              is offered to somebody who is not in it: the members page would
              refuse them and the thread is unreadable. */}
          {!joined && (
            <Button
              label={pending ? 'Request sent' : detail?.privacy === 'closed' ? 'Request to join' : 'Join'}
              icon={pending ? 'clock' : 'user-plus'}
              tone="primary"
              full
              style={{ marginTop: 12 }}
              enabled={!pending}
              busy={joining}
              busyLabel="Joining…"
              accessibilityLabel={pending ? 'Your request to join is waiting for an admin' : `Join ${detail?.name || cm.sport}`}
              onPress={() => void s.toggleCommunity(cm.id)}
            />
          )}

          {joined && (
            <Button
              label={`Members · ${cm.members}`}
              icon="users"
              full
              style={{ marginTop: 12 }}
              accessibilityLabel={`See the ${cm.members} members of ${detail?.name || cm.sport}`}
              onPress={() => s.set('overlay', 'communityMembers')}
            />
          )}

          {/* The thread sits under the identity block, where somebody who has
              just read what the community is goes next. */}
          {joined && (
            <Button
              label={detail?.chatMode === 'newsletter' ? 'Announcements' : 'Community chat'}
              icon="message-circle"
              full
              style={{ marginTop: 12 }}
              accessibilityLabel={`Open the ${detail?.name || cm.sport} community thread`}
              onPress={() => s.set('overlay', 'communityChat')}
            />
          )}

          {/* Five slots wide, always. The tile is the row divided by five,
              measured rather than guessed -- so the strip looks the same
              whether it holds one picture or five, and a tap opens the
              picture full size. */}
          {photos.length > 0 && (
            <View style={{ marginTop: 14 }}>
              <PhotoStrip
                photos={photos}
                label={`${detail?.name || cm.sport} gallery`}
                emptySlots={false}
              />
            </View>
          )}

          <Row style={{ marginTop: 22, marginBottom: 11, justifyContent: 'space-between', alignItems: 'center' }}>
            <SectionHeading>Events</SectionHeading>
            {/* Managers have the Create button below; members may suggest. */}
            {joined && !canManage && (
              <Button label="Suggest event" icon="plus" onPress={s.openSuggestEvent} />
            )}
          </Row>
          {events.length === 0 && (
            <Text style={[t.bodySm, { color: c.txt3 }]}>No events coming up.</Text>
          )}
          <View style={{ gap: 10 }}>
            {events.slice(0, shownEvents).map((ev) => (
              <Card key={ev.id} onPress={() => s.openEvent(ev.id)} style={{ padding: 14 }}
                accessibilityLabel={`${ev.title}, ${ev.whenLabel}, ${ev.loc}, ${ev.attendees} going`}>
                <Row style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
                  <View style={{ flex: 1, paddingRight: 10 }}>
                    <MicroBadge label={ev.type} bg={isMeetup(ev) ? alpha(c.volt, 0.12) : alpha(c.amber, 0.2)} fg={isMeetup(ev) ? c.accent : c.amberText} />
                    <Text style={[t.name, { color: c.txt, marginTop: 6 }]}>{ev.title}</Text>
                    <Text style={[t.bodySm, { color: c.txt2, marginTop: 1 }]}>{ev.whenLabel} · {ev.loc}</Text>
                  </View>
                  <Text style={[t.caption, { color: c.txt3 }]}>{ev.attendees} going</Text>
                </Row>
              </Card>
            ))}
            {events.length > shownEvents && (
              <Button label={`Show all ${events.length} events`} icon="chevron-down" full
                onPress={() => setShownEvents(events.length)} />
            )}
          </View>

          {suggestions.length > 0 && (
            <>
              <SectionHeading style={{ marginTop: 22, marginBottom: 11 }}>Event suggestions</SectionHeading>
              <View style={{ gap: 10 }}>
                {suggestions.map((item) => (
                  <SuggestionCard key={item.id} suggestion={item} canAnswer={canManage}
                    busy={s.writeBusy === `suggestion:${item.id}` || declining === item.id}
                    onApprove={() => void s.approveEventSuggestion(item.id)}
                    onDecline={() => decline(item.id)} />
                ))}
              </View>
            </>
          )}
        </View>
      </ScrollView>

      {canManage && (
        <ScrollAwareFab anim={anim} visible={visible} label="Create event" onPress={() => s.openCreateEvent()} />
      )}
    </View>
  );
}

function SuggestionCard({ suggestion, canAnswer, busy, onApprove, onDecline }: {
  suggestion: EventSuggestion; canAnswer: boolean; busy: boolean; onApprove: () => void; onDecline: () => void;
}) {
  const { c, t } = useTheme();
  return (
    <Card style={{ padding: 14 }}>
      <MicroBadge label={suggestion.type} bg={alpha(c.volt, 0.12)} fg={c.accent} />
      <Text style={[t.name, { color: c.txt, marginTop: 8 }]}>{suggestion.title}</Text>
      <Text style={[t.bodySm, { color: c.txt2, marginTop: 1 }]}>
        {[suggestion.whenLabel, suggestion.loc, suggestion.requestedBy && `from ${suggestion.requestedBy}`].filter(Boolean).join(' · ')}
      </Text>
      {canAnswer ? (
        <Row gap={10} style={{ marginTop: 12 }}>
          <Button label="Approve" icon="check" tone="primary" height={44} busy={busy} busyLabel="Working…"
            accessibilityLabel={`Approve ${suggestion.title}`} onPress={onApprove} />
          <Button label="Decline" icon="x" height={44} enabled={!busy}
            accessibilityLabel={`Decline ${suggestion.title}`} onPress={onDecline} />
        </Row>
      ) : (
        <Text style={[t.caption, { color: c.txt3, marginTop: 8 }]}>Waiting for an admin or moderator.</Text>
      )}
    </Card>
  );
}
