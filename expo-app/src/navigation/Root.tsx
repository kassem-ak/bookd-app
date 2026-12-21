import React, { useEffect, useState } from 'react';
import { Platform, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ConfirmButton } from '../components/ItemMenu';
import { column } from '../components/shell';
import { BrandMark, Button } from '../components/ui';
import {
  AccountState, ensureAppSession, fetchAccountState, NotSignedInError, openAuthLink, signOutUser, takeFreshSignIn,
} from '../lib/session';
import { forgetSignedImages } from '../lib/chatMedia';
import { keep, kept, take } from '../lib/kept';
import { identify } from '../lib/analytics';
import { fetchCoaches, fetchPartners } from '../lib/queries';
import { fetchVisibleModules } from '../lib/modules';
import { fetchGeoStatus } from '../lib/geolock';
import { applySignupProfile, fetchMyProfile } from '../lib/profiles';
import { fetchRegistration, RegistrationState } from '../lib/registration';
import { CompleteRegistration } from '../screens/CompleteRegistration';
import { BiometricLock, useLockWhenAway } from '../screens/BiometricLock';
import { NewPassword } from '../screens/NewPassword';
import { biometricEnabled } from '../lib/biometric';
import { registerPushToken } from '../lib/push';
import { assertSupabaseConfigured, supabase } from '../lib/supabase';
import { errorMessage, useStore } from '../state/store';
import { columnWidth, useTheme } from '../theme';
import { ErrorBanner } from '../components/ErrorBanner';
import { AuthLanding } from '../screens/AuthLanding';
import { ChatScreen } from '../screens/ChatScreen';
import { CourtsScreen } from '../screens/CourtsScreen';
import { MapsScreen } from '../screens/MapsScreen';
import { CommunityScreen } from '../screens/CommunityScreen';
import { DiscoverScreen } from '../screens/DiscoverScreen';
import { ProfileScreen } from '../screens/ProfileScreen';
import { restorePlace, useBack, useLinks } from './history';
import { OverlayStack } from './OverlayRouter';
import { SheetRouter } from './SheetRouter';
import { TabBar } from './TabBar';

/** What to assume when registration cannot be checked: open the app. Someone
 *  who has not registered sees an empty profile and the error strip; someone
 *  who has is not locked out by a network blip. */
const REGISTRATION_UNKNOWN: RegistrationState = {
  complete: true, prefill: { name: '', email: '', avatarUrl: null, provider: 'email' },
};

const ACTIVE: AccountState = { state: 'active', until: null };
const suspendedUntil = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });

// Both dead-end screens below offer the same escape hatch, so they ask the
// same question -- worded once so the two cannot drift apart.
const SIGN_OUT_CONFIRM = {
  title: 'Sign out?',
  body: 'You will need to sign in again to see your bookings and messages.',
  confirmLabel: 'Sign out',
};

const signOut = () => {
  void signOutUser().catch((error) => useStore.getState().set('writeError', errorMessage(error)));
};

// A link that signs somebody in is being checked. Until it answers, "nobody is
// signed in" is not news.
let openingLink = false;

export function Root() {
  assertSupabaseConfigured();
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  const tab = useStore((s) => s.tab);
  const sheet = useStore((s) => s.sheet);
  const restoring = useStore((s) => s.restoring);
  const authUid = useStore((s) => s.authUid);
  const profileRevision = useStore((s) => s.profileRevision);
  const [profileError, setProfileError] = useState<string | null>(null);
  // Whether this account has finished registering, and what its sign-in
  // method already told us. Null while unknown.
  const [registration, setRegistration] = useState<RegistrationState | null>(null);
  const [profileAttempt, setProfileAttempt] = useState(0);
  // Came in through a "reset your password" email and has not chosen one yet.
  const [recovering, setRecovering] = useState(false);
  // What to say on the way in when a link or a provider sent them back without
  // signing them in.
  const [notice, setNotice] = useState<string | null>(null);
  // Signed in just now, with a password or a provider, rather than by a session
  // that was already on the device.
  const [justSignedIn, setJustSignedIn] = useState(false);
  const [account, setAccount] = useState(ACTIVE);

  useEffect(() => {
    ensureAppSession()
      .catch((error) => { if (!(error instanceof NotSignedInError)) console.warn('Supabase session unavailable', error); });
    // A refresh in the middle of choosing the new password.
    if (kept('recovering')) setRecovering(true);
    // Mirror the real (non-anonymous) account into the store for the Profile UI.
    const { data: sub } = supabase.auth.onAuthStateChange((event, session) => {
      const user = session?.user;
      const real = user && !user.is_anonymous;
      const state = useStore.getState();
      const uid = real ? user.id : null;
      if (event === 'PASSWORD_RECOVERY') { keep('recovering', '1'); setRecovering(true); }
      if (event === 'SIGNED_OUT') { keep('recovering', null); setRecovering(false); }
      if (state.authUid !== uid) {
        identify(null);
        // Nothing of one account may be there for the next. What somebody typed
        // on the landing page is their own, so signing in clears nothing.
        if (state.authUid) { state.resetAccount(); forgetSignedImages(); }
        // Not `event`, nor the order events came in: a session found on the
        // device can announce itself as SIGNED_IN too, late on an offline
        // launch. Only a sign-in this process just made counts.
        setJustSignedIn(takeFreshSignIn(user?.email));
        const sought = uid ? take('seek') : null;
        useStore.setState({
          authUid: uid,
          authName: real ? (user.user_metadata?.name as string | undefined) ?? null : null,
          ...(sought ? { authSeek: sought, discSearch: sought } : {}),
        });
        if (uid) { setNotice(null); restorePlace(); }
      }
      // A code nobody here asked for: the email was opened in another browser.
      if (event === 'INITIAL_SESSION' && !uid && Platform.OS === 'web' && /[?&]code=/.test(window.location.search)) {
        setNotice('That link only works in the browser you asked from.');
      }
      state.set('authEmail', real ? user.email ?? null : null);
      if (uid || !openingLink) state.set('restoring', false);
      // Database/auth calls run in the effect below, outside Supabase's auth
      // callback lock. Awaiting them here can deadlock the SSO round-trip.
    });
    return () => sub.subscription.unsubscribe();
  }, []);

  // Whether the owner has to unlock with Face ID or a fingerprint before the
  // app shows. Null while that is being read from the device; true until they
  // do, at launch and again after a while away. Checked per account: turning it
  // on is a choice for your account on this phone, not for every account that
  // signs in on it.
  const [locked, setLocked] = useState<boolean | null>(null);
  useEffect(() => {
    let active = true;
    setLocked(null);
    if (!authUid) return;
    // A password just typed, or a provider just used, is the proof the lock
    // asks for. Asking again made "Sign in another way" lead back to the lock.
    if (justSignedIn) { setLocked(false); return; }
    void biometricEnabled(authUid).then((on) => { if (active) setLocked(on); });
    return () => { active = false; };
  }, [authUid, justSignedIn]);
  useLockWhenAway(authUid, () => setLocked(true));

  // A different account starts unknown. A retry of the same account does not:
  // resetting there would blank the screen between finishing the form and
  // the app appearing.
  useEffect(() => { setRegistration(null); setAccount(ACTIVE); }, [authUid]);

  useEffect(() => {
    let active = true;
    setProfileError(null);
    if (!authUid) return;
    // Asked beside everything else, and answered before anything is drawn: to a
    // suspended account every other answer comes back empty or refused.
    const standing = fetchAccountState().catch(() => ACTIVE);
    void (async () => {
      const applied = await applySignupProfile(authUid);
      if (!active) return;
      // Every way in ends at the same form. If the check itself cannot be made,
      // the app opens rather than trapping someone on a blank screen -- an
      // unregistered account is visibly empty there and the error is shown.
      const known = await fetchRegistration().catch(() => null);
      const found = await standing;
      if (!active) return;
      setAccount(found);
      setRegistration(known ?? REGISTRATION_UNKNOWN);
      if (applied) {
        const state = useStore.getState();
        state.set('signupIntent', null);
        state.set('signupSports', []);
        state.set('profileRevision', state.profileRevision + 1);
        state.openOverlay('editProfile');
      }
      const profile = await fetchMyProfile();
      if (!active) return;
      const state = useStore.getState();
      state.set('authName', profile.name);
      state.set('authAvatarUrl', profile.avatarUrl);
      state.set('authUserId', profile.id);
      // Without this the area only appears after an edit: the store starts
      // empty every launch, so Profile and Discover would show nothing for an
      // account that set its area on a previous run.
      state.set('authLoc', profile.city);
      if (applied) state.set('mode', profile.role === 'coach' ? 'partners' : 'coaches');
      identify(profile.id);
      await Promise.all([state.refreshRole(), state.refreshBlocked(), state.refreshCircle()]);
      // After the profile, because the token row points at the app user id.
      // Never awaited into the error path above: a declined permission prompt
      // is a choice, not a failure of the profile load.
      void registerPushToken(profile.id);
    })().catch(async (error) => {
      const found = await standing;
      if (!active) return;
      setAccount(found);
      setProfileError(errorMessage(error));
      // Never leave the app blank because setup failed: open it, with the error
      // strip and its retry, exactly as it behaved before registration existed.
      setRegistration((known) => known ?? REGISTRATION_UNKNOWN);
    });
    return () => { active = false; };
  }, [authUid, profileAttempt]);

  const [peopleError, setPeopleError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const retryPeople = () => setLoadAttempt((attempt) => attempt + 1);
  const admitted = Boolean(authUid);
  useEffect(() => {
    if (!admitted) return;
    let active = true;
    const state = useStore.getState();
    state.set('loaded', { ...state.loaded, people: false });
    setPeopleError(null);
    Promise.allSettled([fetchCoaches(), fetchPartners()]).then((results) => {
      if (!active) return;
      const state = useStore.getState();
      state.setRemotePeople(results.flatMap((result) => result.status === 'fulfilled' ? result.value : []));
      if (results.some((result) => result.status === 'rejected')) {
        setPeopleError('Some profiles could not load. Please try again.');
      }
    });
    return () => { active = false; };
  }, [admitted, authUid, profileRevision, loadAttempt]);

  // Whether the app operates where this device is connecting from. The server
  // enforces this on every data policy; asking here only lets us say so rather
  // than render screens that would all come back empty.
  const [geoBlocked, setGeoBlocked] = useState(false);
  useEffect(() => {
    if (!admitted) return;
    let active = true;
    fetchGeoStatus().then((status) => { if (active) setGeoBlocked(!status.allowed); });
    return () => { active = false; };
  }, [admitted, authUid, profileAttempt]);

  // Which modules this account may reach. Re-read when the account changes,
  // because an admin sees the testing releases an ordinary member does not.
  const modules = useStore((s) => s.modules);
  const [modulesLoaded, setModulesLoaded] = useState(false);
  const [moduleAttempt, setModuleAttempt] = useState(0);
  useEffect(() => {
    if (!admitted) return;
    let active = true;
    setModulesLoaded(false);
    fetchVisibleModules().then((keys) => {
      if (!active) return;
      const state = useStore.getState();
      state.set('modules', keys);
      // A tab that is no longer released must not stay selected.
      if (!keys.includes(state.tab) && state.tab !== 'profile') {
        state.set('tab', keys[0] ?? '');
      }
    }).catch(() => {
      // Whatever the last answer allowed still stands. Saving a profile on a
      // bad connection used to take every tab away.
    }).finally(() => { if (active) setModulesLoaded(true); });
    return () => { active = false; };
  }, [admitted, authUid, profileRevision, moduleAttempt]);

  // Nobody signed in is known at once; what an account may open takes a moment.
  const known = !restoring && (!authUid || modulesLoaded);
  const suspended = account.state !== 'active';
  useBack(known, Boolean(authUid) && (locked !== false || suspended || recovering));
  useLinks(known && admitted, (url) => {
    openingLink = /[?&#]token_hash=/.test(url);
    void openAuthLink(url).then((problem) => {
      if (!problem) return;
      // Already in: an old link is worth a word, not a trip to the landing page.
      if (useStore.getState().authUid) useStore.getState().set('writeError', problem);
      else setNotice(problem);
    }).catch((error) => setNotice(errorMessage(error))).finally(() => {
      if (!openingLink) return;
      openingLink = false;
      useStore.getState().set('restoring', false);
    });
  });
  const released = (key: string) => tab === key && modules.includes(key);

  // Landing gate. There is no guest tier: nothing in the app renders until a
  // registered account is signed in.
  if (restoring && !authUid) return <View style={{ flex: 1, backgroundColor: c.bg }} />;
  if (!authUid) return <AuthLanding notice={notice} />;

  // Before everything: it is what they opened the email for.
  if (recovering) return <NewPassword onDone={() => { keep('recovering', null); setRecovering(false); }} />;

  // Locked comes before everything else that is signed in, the registration
  // form included: whoever is holding the phone has not yet shown they are the
  // account's owner, so nothing of the account is theirs to see.
  if (locked === null) return <View style={{ flex: 1, backgroundColor: c.bg }} />;
  if (locked) return <BiometricLock onUnlocked={() => setLocked(false)} />;

  if (suspended) return (
    <View style={{ flex: 1, backgroundColor: c.bg, alignItems: 'center', justifyContent: 'center', padding: 28 }}>
      <BrandMark size={44} />
      <Text accessibilityRole="header" style={{ color: c.txt, fontSize: 22, textAlign: 'center', marginTop: 18, marginBottom: 12 }}>
        {account.state === 'banned' ? 'Your account is banned'
          : account.until ? `Your account is suspended until ${suspendedUntil(account.until)}` : 'Your account is suspended'}
      </Text>
      <Text style={{ color: c.txt3, textAlign: 'center', marginBottom: 20 }}>
        {account.state === 'banned' ? 'You cannot use BOOK’D with this account.'
          : `You cannot book, post or message${account.until ? ' until then' : ' for now'}.`}
      </Text>
      <ConfirmButton label="Sign out" icon="log-out" confirm={SIGN_OUT_CONFIRM} onPress={signOut} />
      <ErrorBanner />
    </View>
  );

  // Signed in, not yet registered: the one form every method lands on. Before
  // the region check would be friendlier, but a blocked region could not use
  // the account anyway, so it stays second.
  const unregistered = registration && !registration.complete;

  if (geoBlocked) return (
    <View style={{ flex: 1, backgroundColor: c.bg, paddingTop: insets.top, paddingBottom: insets.bottom }}>
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 28 }}>
        {/* The two screens with no header, no tab bar and no way onward. The
            mark is the only thing that says which app this is. */}
        <BrandMark size={44} />
        <Text accessibilityRole="header" style={{ color: c.txt, fontSize: 22, textAlign: 'center', marginTop: 18, marginBottom: 12 }}>
          BOOK'D is not available in your region yet
        </Text>
        <Text style={{ color: c.txt3, textAlign: 'center' }}>
          You're signed in. Access depends on the country your network connects from.
        </Text>
        <View style={{ flexDirection: 'row', gap: 12, marginTop: 20 }}>
          <Button label="Check again" icon="refresh-cw"
            onPress={() => {
              setProfileAttempt((attempt) => attempt + 1);
              retryPeople();
              setModuleAttempt((attempt) => attempt + 1);
            }} />
          <ConfirmButton label="Sign out" icon="log-out" confirm={SIGN_OUT_CONFIRM} onPress={signOut} />
        </View>
      </View>
      <ErrorBanner />
    </View>
  );

  // Until it is known whether this account has registered, nothing is shown:
  // flashing the app and then swapping it for the form looks like a crash.
  if (!registration) return <View style={{ flex: 1, backgroundColor: c.bg }} />;

  if (unregistered) return (
    <>
      <CompleteRegistration
        prefill={registration.prefill}
        onDone={() => {
          setRegistration({ ...registration, complete: true });
          // Re-read the account now that it has a profile, and bring the
          // people list up so the new profile is not missing from it.
          setProfileAttempt((attempt) => attempt + 1);
          const state = useStore.getState();
          state.set('profileRevision', state.profileRevision + 1);
        }}
      />
      <ErrorBanner />
    </>
  );

  return (
    <View style={{ flex: 1, backgroundColor: c.bg }}>
      <OverlayStack>
      {/* The map is the one page that is better for a wide window. */}
      <View style={[{ flex: 1, paddingTop: insets.top }, tab !== 'maps' && column(columnWidth.list)]}>
        {profileError && <View style={{ padding: 12, gap: 10, alignItems: 'flex-start', backgroundColor: c.surface }}>
          <Text style={{ color: c.danger }}>Profile setup could not finish: {profileError}</Text>
          <Button label="Try again" icon="refresh-cw" tone="danger"
            accessibilityLabel="Retry saving your signup profile"
            onPress={() => setProfileAttempt(profileAttempt + 1)} />
        </View>}
        {/* Rendering is gated on the same server answer as the tab bar, so a
            stale `tab` value from a module withdrawn mid-session cannot keep
            the screen on screen. */}
        {released('discover') && <DiscoverScreen loadError={peopleError} onRetry={retryPeople} />}
        {released('maps') && <MapsScreen loadError={peopleError} onRetry={retryPeople} />}
        {released('courts') && <CourtsScreen />}
        {released('community') && <CommunityScreen />}
        {released('chat') && <ChatScreen />}
        {/* Off-nav destination: Profile opens from the header person icon.
            The Shop section is parked — its screens and overlays are still
            in the tree, just unreachable until it comes back. */}
        {tab === 'profile' && <ProfileScreen />}
        {/* Every module withdrawn, or the lookup failed. Saying so beats a
            blank screen that looks like a crash. */}
        {modulesLoaded && modules.length === 0 && tab !== 'profile' && (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 28 }}>
            <BrandMark size={40} />
            <Text style={{ color: c.txt, fontSize: 17, textAlign: 'center', marginTop: 16, marginBottom: 8 }}>
              Nothing to show yet
            </Text>
            <Text style={{ color: c.txt3, textAlign: 'center' }}>
              No sections have been released to your account, or they could not be checked.
            </Text>
            {/* With no module released the tab bar renders nothing and no
                screen renders its header, so these two buttons are the only
                way out. Without them this state is a dead end: Profile is not
                offered because it draws no header of its own and would be a
                second trap. */}
            <View style={{ flexDirection: 'row', gap: 12, marginTop: 20 }}>
              <Button label="Check again" icon="refresh-cw"
                onPress={() => setModuleAttempt(moduleAttempt + 1)} />
              <ConfirmButton label="Sign out" icon="log-out" confirm={SIGN_OUT_CONFIRM} onPress={signOut} />
            </View>
          </View>
        )}
      </View>
      <TabBar />
      </OverlayStack>
      {/* handoff v2: bottom sheets sit above overlays */}
      <SheetRouter id={sheet} />
      <ErrorBanner />
    </View>
  );
}
