import React, { ReactNode, useEffect, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { FramePlace, OUT_OF_REACH, OverlayFrame } from '../components/Overlay';
import { Frame, subjectOf } from '../state/overlayStack';
import { useStore } from '../state/store';
import { CircleOverlay } from '../overlays/CircleOverlay';
import { BlockedPeopleOverlay, ChangePasswordOverlay } from '../overlays/AccountOverlays';
import { CoachingOverlay } from '../overlays/CoachingOverlay';
import { PartnerSessionOverlay } from '../overlays/PartnerSessionOverlay';
import { EditProfileOverlay } from '../overlays/EditProfileOverlay';
import { MyCommunitiesOverlay } from '../overlays/MyCommunitiesOverlay';
import { CommunityProfileOverlay } from '../overlays/CommunityProfileOverlay';
import { RegistrationOverlay } from '../overlays/RegistrationOverlay';
import { CoachDayViewOverlay } from '../overlays/CoachDayViewOverlay';
import { PersonOverlay } from '../overlays/PersonOverlay';
import { BookingOverlay } from '../overlays/BookingOverlay';
import { EarningsOverlay } from '../overlays/EarningsOverlay';
import { PaymentHistoryOverlay } from '../overlays/PaymentHistoryOverlay';
import { BookingsOverlay } from '../overlays/BookingsOverlay';
import {
  EventDetailOverlay,
  CreateEventOverlay,
  StartCommunityOverlay,
  RequestOverlay,
  EventSuggestionOverlay,
} from '../overlays/CommunityOverlays';
import { CommunityChatOverlay } from '../overlays/CommunityChatOverlay';
import { CommunityMembersOverlay } from '../overlays/CommunityMembersOverlay';
import { CommunityManageOverlay } from '../overlays/CommunityManageOverlay';
import { EventManageOverlay } from '../overlays/EventManageOverlay';
import {
  ConversationOverlay,
  NotificationsOverlay,
  ReportOverlay,
} from '../overlays/UtilityOverlays';
import {
  CoachRequestsOverlay,
  CoachPackagesOverlay,
} from '../overlays/CoachOverlays';
import { CoachHoursOverlay, CoachSubjectsOverlay } from '../overlays/CoachSubjectsOverlay';
import { PaymentMethodsOverlay } from '../overlays/PaymentMethodsOverlay';

/** The app's pages with the full screens stacked over them.
 *
 *  Every open screen stays mounted under the one above it. That is what keeps a
 *  list where it was scrolled to, and a form as it was typed, when somebody
 *  comes back to it. Each is told what it is about by its own frame. */
export function OverlayStack({ children }: { children: ReactNode }) {
  const overlay = useStore((s) => s.overlay);
  const frameKey = useStore((s) => s.frameKey);
  const stack = useStore((s) => s.stack);
  const leaving = useStore((s) => s.leaving);
  // The newest screen that has finished arriving. Keys only go up, so anything
  // at or below it is fully there, and whatever it covers cannot be seen.
  const [arrived, setArrived] = useState(0);
  const settled = overlay !== null && frameKey <= arrived;

  const frames: { key: number; id: string; covered: Frame | null; place: FramePlace }[] = [
    ...stack.map((frame) => ({ key: frame.key, id: frame.overlay, covered: frame, place: 'under' as const })),
    ...(overlay ? [{ key: frameKey, id: overlay, covered: null, place: 'top' as const }] : []),
  ];
  if (leaving) {
    // A replaced screen waits underneath until the new one has covered it.
    const at = leaving.how === 'replace' ? Math.max(frames.length - 1, 0) : frames.length;
    frames.splice(at, 0, { key: leaving.frame.key, id: leaving.frame.overlay, covered: leaving.frame, place: leaving.how });
  }
  const gone = (key: number) => {
    if (useStore.getState().leaving?.frame.key === key) useStore.setState({ leaving: null });
  };
  const entered = (key: number) => {
    setArrived((newest) => Math.max(newest, key));
    const { leaving: last, frameKey: top } = useStore.getState();
    if (last?.how === 'replace' && key === top) gone(last.frame.key);
  };

  return (
    <View style={{ flex: 1 }}>
      {/* Out of reach of assistive tech while an overlay is up.
          An overlay covers the screen, but the tab bar underneath stayed in
          the accessibility tree: a screen reader could reach and activate
          Discover or Chat through a sheet that was visually on top of them,
          switching the screen behind without dismissing anything. Sighted
          users cannot do this, which is exactly why it went unnoticed. */}
      <View
        // Three props because each platform honours a different one, and
        // getting only the first two was the bug: `accessibilityElementsHidden`
        // is iOS, `importantForAccessibility` is Android, and neither reaches
        // react-native-web -- where this was actually caught.
        aria-hidden={!!overlay}
        accessibilityElementsHidden={!!overlay}
        importantForAccessibility={overlay ? 'no-hide-descendants' : 'auto'}
        pointerEvents={overlay ? 'none' : 'auto'}
        style={[StyleSheet.absoluteFill, settled && OUT_OF_REACH]}
      >
        {children}
      </View>
      {frames.map((frame) => (
        <OverlayFrame key={frame.key} frameKey={frame.key} covered={frame.covered} place={frame.place}
          hidden={settled && frame.place === 'under'} onEntered={entered} onLeft={gone}>
          <Screen id={frame.id} />
        </OverlayFrame>
      ))}
    </View>
  );
}

const Screen = React.memo(function Screen({ id }: { id: string }) {
  // Somebody the lists do not hold -- a community member, your own profile, a
  // shared link -- is read by id here, once, for every screen about a person.
  const personId = useStore((s) => (
    subjectOf(id) === 'openId' && s.openId && !s.remotePeople.some((person) => person.id === s.openId) ? s.openId : null
  ));
  const profileRevision = useStore((s) => s.profileRevision);
  const lookUpPerson = useStore((s) => s.lookUpPerson);
  useEffect(() => { if (personId) void lookUpPerson(personId); }, [personId, profileRevision, lookUpPerson]);
  return <OverlayRouter id={id} />;
});

/** An id nothing answers to must not leave an empty layer over the app. */
function NoSuchScreen() {
  const closeOverlay = useStore((s) => s.closeOverlay);
  useEffect(() => { closeOverlay(); }, [closeOverlay]);
  return null;
}

function OverlayRouter({ id }: { id: string }) {
  switch (id) {
    case 'editProfile':
      return <EditProfileOverlay />;
    // 'community' was the second community page; a restored stack may still name it.
    case 'community':
    case 'communityProfile':
      return <CommunityProfileOverlay />;
    case 'partnerSession':
      return <PartnerSessionOverlay />;
    case 'coaching':
      return <CoachingOverlay />;
    case 'circle':
      return <CircleOverlay />;
    case 'blockedPeople':
      return <BlockedPeopleOverlay />;
    case 'changePassword':
      return <ChangePasswordOverlay />;
    case 'myCommunities':
      return <MyCommunitiesOverlay />;
    case 'registration':
    case 'communityRegister':
      // handoff v2 section 9: one shared form for community / venue / shop
      return <RegistrationOverlay />;
    case 'coachDayView':
      return <CoachDayViewOverlay />;
    case 'person':
      return <PersonOverlay />;
    case 'booking':
      return <BookingOverlay />;
    case 'bookings':
      return <BookingsOverlay />;
    case 'event':
      return <EventDetailOverlay />;
    case 'manageEvent':
      return <EventManageOverlay />;
    case 'createEvent':
      return <CreateEventOverlay />;
    case 'suggestEvent':
      return <EventSuggestionOverlay />;
    // The old editor only held the description. Everything a community has --
    // its name, privacy, sport, picture, gallery, the queue at its door and who
    // runs it -- now lives on one screen, so there is one place to look.
    case 'editCommunity':
      return <CommunityManageOverlay />;
    case 'communityMembers':
      return <CommunityMembersOverlay />;
    case 'communityChat':
      return <CommunityChatOverlay />;
    case 'startCommunity':
      return <StartCommunityOverlay />;
    case 'request':
      return <RequestOverlay />;
    case 'conversation':
      return <ConversationOverlay />;
    case 'notifications':
      return <NotificationsOverlay />;
    case 'report':
      return <ReportOverlay />;
    case 'coachRequests':
      return <CoachRequestsOverlay />;
    // The old slot-by-slot schedule editor is gone; `coachSchedule` now opens
    // the hours screen, so any link still pointing at it lands somewhere real.
    case 'coachSchedule':
    case 'coachHours':
      return <CoachHoursOverlay />;
    case 'coachSubjects':
      return <CoachSubjectsOverlay />;
    case 'coachPackages':
      return <CoachPackagesOverlay />;
    case 'paymentMethods':
      return <PaymentMethodsOverlay />;
    case 'earnings':
      return <EarningsOverlay />;
    case 'paymentHistory':
      return <PaymentHistoryOverlay />;
    default:
      return <NoSuchScreen />;
  }
}
