import * as Linking from 'expo-linking';
import * as WebBrowser from 'expo-web-browser';
import { Platform } from 'react-native';
import { identify, track } from './analytics';
import { supabase, assertSupabaseConfigured, supabaseUrl } from './supabase';
import { unregisterPushToken } from './push';
import { bindSignupEmail } from './signup';

WebBrowser.maybeCompleteAuthSession();

let pendingSession: Promise<string> | null = null;
// The public.users id behind each auth id checked this launch. Nearly every
// read and write asks who we are, and the answer is a round trip that never
// changes -- so it is asked once per account rather than once per query.
const appUserIds = new Map<string, string>();

// Ensures a Supabase session before a write. BOOK'D has no guest tier: every
// account is a registered one, so this reports the signed-in identity and
// refuses rather than creating anything. It used to mint an anonymous account
// on first launch, before the user had chosen anything at all.
//
// A session whose account no longer exists. PostgREST reports the failed
// foreign key as 23503; the auth layer reports the missing subject separately.
function isStaleSessionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { code?: string; message?: string };
  if (e.code === '23503') return true;
  const message = (e.message ?? '').toLowerCase();
  return message.includes('users_auth_id_fkey')
    || message.includes('user from sub claim')
    || message.includes('user not found');
}

/** Thrown when a write is attempted with no signed-in account. The UI that
 *  allowed it is the bug; this makes that visible instead of writing as
 *  somebody else. */
export class NotSignedInError extends Error {
  constructor() {
    super('Sign in to continue.');
    this.name = 'NotSignedInError';
  }
}

export async function ensureAppSession() {
  assertSupabaseConfigured();
  if (pendingSession) return pendingSession;

  pendingSession = (async () => {
    const { data: existing, error: sessionError } = await supabase.auth.getSession();
    if (sessionError) throw sessionError;

    const user = existing.session?.user ?? null;
    if (!user) throw new NotSignedInError();

    // The stored token can outlive its account: deleted from another device,
    // or removed by an admin. auth.uid() then points at a row that is gone and
    // every write fails its foreign key forever, wedging the app on a session
    // it can never complete. Sign out so the landing gate can take over --
    // there is no anonymous identity to fall back to any more.
    if (!appUserIds.has(user.id)) {
      const { data, error } = await supabase.rpc('current_app_user');
      if (error) {
        if (!isStaleSessionError(error)) throw error;
        await supabase.auth.signOut({ scope: 'local' });
        throw new NotSignedInError();
      }
      // No id yet is not remembered: the row can still appear.
      if (typeof data === 'string') appUserIds.set(user.id, data);
    }
    return user.id;
  })();

  try {
    return await pendingSession;
  } finally {
    pendingSession = null;
  }
}

/** The signed-in account's public.users id.
 *
 *  Lives here rather than in bookings.ts, where it used to. Half the app asks
 *  for it, including partners.ts -- and once bookings.ts needed partner
 *  sessions in the same list, the two files imported each other. Metro does not
 *  guarantee which side of a cycle resolves first, and the failure looks like a
 *  function that is undefined only sometimes.
 *
 *  `ensureAppSession()` returns an AUTH id, which is not what these tables key
 *  on. Ask the server which app user we are rather than guessing.
 */
export async function currentAppUserId(): Promise<string> {
  const id = appUserIds.get(await ensureAppSession());
  if (!id) throw new Error('This account has no profile yet.');
  return id;
}

/** Whether the account may be used at all. A suspended or banned one gets
 *  nothing back from any other query, so this is the only way to say why. */
export type AccountState = { state: 'active' | 'suspended' | 'banned'; until: string | null };

export async function fetchAccountState(): Promise<AccountState> {
  const { data, error } = await supabase.rpc('my_account_state');
  const row = (Array.isArray(data) ? data[0] : data) as { state?: string; suspended_until?: string | null } | null;
  // Not being able to ask is not a suspension: the server refuses the rest anyway.
  if (error || (row?.state !== 'suspended' && row?.state !== 'banned')) return { state: 'active', until: null };
  return { state: row.state, until: row.suspended_until ?? null };
}

// ---- real auth (email/password) -------------------------------------------

// A sign-in this process made, with a password, a sign-up or a provider, is
// the proof the biometric lock asks for. Proof is the user id a call returned
// on success, never the attempt: while one is in flight the lock waits, and a
// session that is not the one it returned is checked like any other.
let provenUid: string | null = null;
let inFlight = 0;
const proofWatchers = new Set<() => void>();
export function proofFor(uid: string): 'proven' | 'pending' | 'none' {
  if (provenUid === uid) { provenUid = null; return 'proven'; }
  return inFlight > 0 ? 'pending' : 'none';
}
export function onProofSettled(watch: () => void): () => void {
  proofWatchers.add(watch);
  return () => { proofWatchers.delete(watch); };
}
type AuthResult = { data: { session: { user: { id: string } } | null } | null; error: unknown };
async function asProof<T extends AuthResult>(run: () => Promise<T>): Promise<T> {
  inFlight += 1;
  try {
    const result = await run();
    const id = result.error ? null : result.data?.session?.user.id ?? null;
    if (id) provenUid = id;
    return result;
  } finally {
    inFlight -= 1;
    proofWatchers.forEach((watch) => watch());
  }
}

export async function signInEmail(email: string, password: string) {
  await bindSignupEmail(email);
  const { error } = await asProof(() => supabase.auth.signInWithPassword({ email, password }));
  if (error) throw error;
  track('email_sign_in');
}

/** Send a password-reset email. Returns true when the email was accepted. */
export async function resetPassword(email: string): Promise<void> {
  assertSupabaseConfigured();
  const { error } = await supabase.auth.resetPasswordForEmail(email, {
    redirectTo: webOrigin() ?? Linking.createURL('reset-password'),
  });
  if (error) throw error;
  track('password_reset_requested');
}

/** Set a new password, and end every other session: whoever else had the old
 *  one is signed out by this. */
export async function updatePassword(next: string): Promise<void> {
  const { error } = await supabase.auth.updateUser({ password: next });
  if (error) throw error;
  // The point of a new password is that the old one stops working everywhere.
  // A failure here is said, not swallowed.
  let { error: revokeError } = await supabase.auth.signOut({ scope: 'others' });
  if (revokeError) ({ error: revokeError } = await supabase.auth.signOut({ scope: 'others' }));
  if (revokeError) throw new Error('Your password changed, but other devices may still be signed in. Sign out and back in to end them.');
}

/** Change the password of the signed-in account. The current one is checked
 *  first, so an unlocked phone is not enough to take the account. */
export async function changePassword(current: string, next: string): Promise<void> {
  const { data } = await supabase.auth.getUser();
  const email = data.user?.email;
  if (!email) throw new NotSignedInError();
  const { error } = await supabase.auth.signInWithPassword({ email, password: current });
  if (error) {
    throw /invalid login credentials/i.test(error.message) ? new Error('That is not your current password.') : error;
  }
  await updatePassword(next);
}

/** Whether this account signs in with a password at all. One made with Google
 *  has none to change. */
export async function hasPassword(): Promise<boolean> {
  const { data } = await supabase.auth.getUser();
  return Boolean(data.user?.identities?.some((identity) => identity.provider === 'email'));
}

// ---- links from an email ----------------------------------------------------

const LINK_EXPIRED = 'That link has expired or was already used.';
export const SIGN_IN_UNFINISHED = 'Sign-in did not finish. Please try again.';
const ALREADY_IN = 'You are already signed in. To use a reset link, sign out first.';

const param = (url: string, name: string) => {
  const found = new RegExp(`[?&#]${name}=([^&#]*)`).exec(url)?.[1];
  return found ? decodeURIComponent(found.replace(/\+/g, ' ')) : null;
};

/** Act on a link from one of our emails, or on the refusal one came back with.
 *
 *  Returns null when there is nothing to say: it was not such a link, or it
 *  worked and the sign-in listener has been told. Otherwise, the sentence to
 *  show. A `code` on the web is the client's own business (supabase.ts). */
export async function openAuthLink(url: string): Promise<string | null> {
  const refusal = param(url, 'error_code') ?? param(url, 'error');
  if (refusal) return refusal === 'otp_expired' ? LINK_EXPIRED : SIGN_IN_UNFINISHED;

  // Our emails send only a password reset this way.
  const tokenHash = param(url, 'token_hash');
  if (tokenHash && param(url, 'type') !== 'recovery') return SIGN_IN_UNFINISHED;
  // Only our reset link carries a code here. The one a provider sends back is
  // exchanged by signInWithProvider, and a code works once.
  const code = Platform.OS !== 'web' && url.includes('reset-password') ? param(url, 'code') : null;
  if (!tokenHash && !code) return null;
  // A reset link signs in as whoever it belongs to. Somebody already in is not
  // switched to another account by a link they were sent.
  const { data: current, error: unknown } = await supabase.auth.getSession();
  if (unknown) return SIGN_IN_UNFINISHED;
  if (current.session?.user && !current.session.user.is_anonymous) return ALREADY_IN;
  const { error } = tokenHash
    ? await supabase.auth.verifyOtp({ token_hash: tokenHash, type: 'recovery' })
    : await supabase.auth.exchangeCodeForSession(code as string);
  return error ? LINK_EXPIRED : null;
}

/** Where an email or a provider sends a browser back to: this page, without
 *  what was in its address. Null on a phone. */
const webOrigin = () => (
  Platform.OS === 'web' && typeof window !== 'undefined' ? window.location.origin + window.location.pathname : null
);

// Returns true when the project requires email confirmation (no session yet).
export async function signUpEmail(name: string, email: string, password: string) {
  await bindSignupEmail(email);
  // Drop any anonymous guest session first so the signup creates a clean user.
  const { data: existing } = await supabase.auth.getSession();
  if (existing.session?.user?.is_anonymous) await supabase.auth.signOut({ scope: 'local' });

  const { data, error } = await asProof(() => supabase.auth.signUp({
    email,
    password,
    // Only the name. Role and interests are no longer chosen before the account
    // exists: every method fills them in on the same form after signing in. A
    // default role here would create a member profile on first sign-in and the
    // form would never appear.
    options: { data: { name } },
  }));
  if (error) throw error;
  track('email_sign_up', { confirmation_required: !data.session });
  return !data.session;
}

export async function signOutUser() {
  // Before the sign-out, not after: deleting the row is gated by
  // `user_id = current_app_user()`, so once the session is gone the token
  // cannot be removed -- and the next account on this phone would keep
  // receiving the previous one's notifications.
  await unregisterPushToken();
  // This device only. The default signs the account out everywhere.
  const { error } = await supabase.auth.signOut({ scope: 'local' });
  if (error) throw error;
}

// ---- SSO (Facebook / Google / Microsoft / Apple) --------------------------
// Web: full-page redirect to the provider and back (PKCE code parsed by the
// client via detectSessionInUrl). Native: system browser session that returns
// through the bookd:// deep link, then we exchange the code manually.
// 'azure' is Supabase's id for Microsoft Entra / Microsoft accounts.
export type SsoProvider = 'google' | 'facebook' | 'azure' | 'apple';

export const SSO_LABELS: Record<SsoProvider, string> = {
  google: 'Google',
  facebook: 'Facebook',
  azure: 'Microsoft',
  apple: 'Apple',
};

/** The ones on offer. Apple is still off in Supabase Auth, so its button could
 *  only ever answer "not set up yet". Add 'apple' here once it is on -- before
 *  an iPhone release, because the App Store requires it beside the others. */
export const SSO_PROVIDERS: readonly SsoProvider[] = ['facebook', 'google', 'azure'];

/** Thrown when the provider is switched off in Supabase Auth. */
export class ProviderDisabledError extends Error {
  constructor(public provider: SsoProvider) {
    super(`${SSO_LABELS[provider]} sign-in is not set up yet. Use your email and password for now.`);
    this.name = 'ProviderDisabledError';
  }
}

// GoTrue only reports a disabled provider when the authorize URL is actually
// requested, so handing that URL straight to the browser showed the raw
// {"msg":"Unsupported provider..."} JSON in a tab. Probe the plain authorize
// endpoint first and fail with something a person can read. Cached per
// session; a network failure falls through so the real flow reports it.
const providerChecked = new Set<SsoProvider>();

async function assertProviderEnabled(provider: SsoProvider) {
  if (providerChecked.has(provider)) return;
  let disabled = false;
  try {
    const res = await fetch(`${supabaseUrl}/auth/v1/authorize?provider=${provider}`);
    if (res.status === 400) {
      const body = (await res.json().catch(() => null)) as { msg?: string } | null;
      disabled = /not enabled|unsupported provider/i.test(body?.msg ?? '');
    }
  } catch {
    return; // offline or blocked — let the normal flow surface it
  }
  if (disabled) {
    track('sso_unavailable', { provider });
    throw new ProviderDisabledError(provider);
  }
  providerChecked.add(provider);
}

export async function signInWithProvider(provider: SsoProvider) {
  track('sso_attempted', { provider });
  assertSupabaseConfigured();
  await assertProviderEnabled(provider);
  // Drop any anonymous guest session so the SSO account is a clean identity.
  const { data: existing } = await supabase.auth.getSession();
  if (existing.session?.user?.is_anonymous) await supabase.auth.signOut({ scope: 'local' });

  // Supabase needs Microsoft's email claim to identify the account.
  const scopes = provider === 'azure' ? 'email' : undefined;
  if (Platform.OS === 'web') {
    const redirectTo = webOrigin() ?? undefined;
    const { error } = await supabase.auth.signInWithOAuth({ provider, options: { redirectTo, scopes } });
    if (error) throw error;
    return false; // browser navigates away
  }

  const redirectTo = Linking.createURL('auth-callback');
  const { data, error } = await supabase.auth.signInWithOAuth({
    provider,
    options: { redirectTo, scopes, skipBrowserRedirect: true },
  });
  if (error) throw error;
  if (!data.url) throw new Error('No auth URL returned');

  const result = await WebBrowser.openAuthSessionAsync(data.url, redirectTo);
  if (result.type !== 'success') return false; // user cancelled

  const code = new URL(result.url).searchParams.get('code');
  if (!code) throw new Error('No auth code in callback');
  const { error: exchangeError } = await asProof(() => supabase.auth.exchangeCodeForSession(code));
  if (exchangeError) throw exchangeError;
  return true;
}

/** The word someone types to confirm deleting their account.
 *
 *  A second tap is something a thumb does by accident on a list where the row
 *  above it is Sign out. Typing a word is not -- it is the smallest gesture
 *  that cannot happen without having read the sentence above it.
 */
export const DELETE_WORD = 'delete';

/** Whether what was typed confirms deletion.
 *
 *  Case and surrounding space are forgiven: someone who typed "Delete" on a
 *  phone keyboard that capitalises the first letter meant it, and refusing them
 *  would only teach them to distrust the field. Anything else is not a
 *  confirmation, including the empty string -- which is what the field holds
 *  before anyone has decided.
 */
export function confirmsDeletion(typed: string): boolean {
  return typed.trim().toLowerCase() === DELETE_WORD;
}

/**
 * Delete the signed-in account.
 *
 * Both stores require this in-app wherever an app allows account creation, so
 * it is a release gate, not a nicety. The work happens in the `delete-account`
 * Edge Function because removing the auth user needs the service role, which
 * must never reach the client.
 *
 * It anonymises rather than hard-deletes: public.users is the parent of
 * thirteen NO ACTION foreign keys, and a coach's booking history is their
 * record as much as the client's. Identity is stripped, personal rows and
 * stored OAuth tokens are removed, and the credentials are destroyed.
 */
export async function deleteAccount(): Promise<void> {
  const { data: session } = await supabase.auth.getSession();
  if (!session.session) throw new Error('Sign in first.');

  await unregisterPushToken();
  const { data, error } = await supabase.functions.invoke('delete-account', { method: 'POST' });
  // A refusal ("You still have 1 session booked...") arrives as a non-2xx
  // reply, whose body the client keeps out of `error.message`.
  if (error) throw new Error((await (error as { context?: Response }).context?.json?.().catch(() => null))?.error ?? error.message);
  if (data && typeof data === 'object' && 'error' in data) {
    throw new Error(String((data as { error: unknown }).error));
  }
  identify(null);
  track('account_deleted');
  // The credentials are gone; drop the local session so the app returns to the
  // landing gate instead of holding a token that no longer resolves.
  await supabase.auth.signOut({ scope: 'local' });
}
