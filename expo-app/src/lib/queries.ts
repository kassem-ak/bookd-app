// Data-access layer for Supabase. Public reads power browsing screens; writes are gated by RLS.
import { cleanNote, noteKey, SlotNotes } from './availability';
import { currentAppUserId } from './bookings';
import { markScheduleNotesSchemaMissing, scheduleNotesSchemaReady } from './schema';
import { screenQuietly } from './gwin';
import { ensureAppSession } from './session';
import { supabase } from './supabase';
import { CoachPkg, Person } from '../state/models';
import { GeoPoint, parseGeoPoint } from './geo';

export type DiscoverSort = 'rating' | 'price' | 'distance';

export type CartCheckoutItem = {
  product_id: string;
  qty: number;
};

async function callRpc<T>(name: string, args?: Record<string, unknown>) {
  await ensureAppSession();
  const { data, error } = await supabase.rpc(name, args ?? {});
  if (error) throw error;
  return data as T;
}

function firstRow<T>(rows: T[] | T | null): T {
  if (Array.isArray(rows)) {
    if (!rows[0]) throw new Error('No row returned');
    return rows[0];
  }
  if (!rows) throw new Error('No row returned');
  return rows;
}

// --- health check: confirms env + connectivity + a readable table ---
export async function pingSupabase() {
  const { count, error } = await supabase
    .from('coach_profiles')
    .select('*', { count: 'exact', head: true });
  return { ok: !error, count: count ?? 0, error: error?.message };
}

type RelatedProfile = { name?: string | null; avatar_url?: string | null; profile_tags?: { tag: string }[] };
type RelatedName = RelatedProfile | RelatedProfile[] | null;

type GeoPerson = Person & {
  coordinates?: GeoPoint | null;
};

type RemotePackage = {
  id: string;
  sessions?: number | null;
  price_cents?: number | null;
  active?: boolean | null;
};

type RemoteCoach = {
  user_id: string;
  headline?: string | null;
  bio?: string | null;
  level?: string | null;
  price_cents?: number | null;
  reply_time?: string | null;
  coach_sports?: { position?: number | null; sport?: { name?: string | null } | { name?: string | null }[] | null }[] | null;
  sessions_count?: number | null;
  rating_avg?: number | string | null;
  reviews_count?: number | null;
  boosted?: boolean | null;
  user?: RelatedName;
  sport?: RelatedName;
  location?: unknown;
  packages?: RemotePackage[] | null;
};

function firstRelated<T>(value: T | T[] | null | undefined): T | undefined {
  if (Array.isArray(value)) return value[0];
  return value ?? undefined;
}

function toNumber(value: number | string | null | undefined) {
  const num = typeof value === 'number' ? value : Number(value ?? 0);
  return Number.isFinite(num) ? num : 0;
}

function fromRemoteCoach(row: RemoteCoach): GeoPerson {
  const name = firstRelated(row.user)?.name ?? 'Coach';
  const sport = firstRelated(row.sport)?.name ?? 'Coaching';
  const packages: CoachPkg[] = (row.packages ?? [])
    .filter((pkg) => pkg.active !== false && (pkg.sessions ?? 0) > 0)
    .map((pkg) => ({ id: pkg.id, sessions: pkg.sessions ?? 1, price: (pkg.price_cents ?? 0) / 100 }))
    .filter((pkg) => pkg.id && pkg.price >= 0)
    .sort((a, b) => a.sessions - b.sessions);
  const headline = row.headline ?? row.level ?? 'Coach';
  const teaches = [...(row.coach_sports ?? [])]
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map((entry) => firstRelated(entry.sport)?.name)
    .filter((name): name is string => Boolean(name));
  const coordinates = parseGeoPoint(row.location ?? row);
  return {
    id: row.user_id,
    name,
    avatarUrl: firstRelated(row.user)?.avatar_url,
    sport,
    rating: toNumber(row.rating_avg),
    reviews: row.reviews_count ?? 0,
    price: (row.price_cents ?? 0) / 100,
    boosted: Boolean(row.boosted),
    distance: Number.POSITIVE_INFINITY,
    level: row.level ?? headline,
    sessions: String(row.sessions_count ?? 0),
    reply: row.reply_time ?? '',
    bio: row.bio ?? row.headline ?? '',
    // What they teach and what they do are now two lists. `tags` keeps its old
    // meaning of "everything about this person" for search and the card, and
    // the profile screen reads the two below so it can label them honestly --
    // a swimming coach who plays chess no longer advertises chess coaching.
    teaches,
    plays: (firstRelated(row.user)?.profile_tags ?? [])
      .map((tag) => tag.tag)
      .filter((tag) => !teaches.includes(tag)),
    tags: [...new Set([...(firstRelated(row.user)?.profile_tags ?? []).map((tag) => tag.tag), ...teaches, headline, sport].filter(Boolean))],
    isCoach: true,
    packages,
    coordinates,
  };
}

// --- Discover: coaches ordered by rating or price, with joined name + sport ---
type CoachPackageRow = {
  id: string;
  coach_id: string;
  sessions: number;
  price_cents: number;
  active: boolean;
};

/** Your own id, or null when nothing is signed in.
 *
 *  Never throws: a people list that cannot resolve the viewer should show
 *  everybody rather than nobody. The server refuses a self-booking regardless,
 *  so this is about not being shown yourself, not about enforcement. */
async function meOrNull(): Promise<string | null> {
  try {
    return await currentAppUserId();
  } catch {
    return null;
  }
}

/** Drop the viewer from a list of people.
 *
 *  A coach who also trains -- which the app encourages -- otherwise finds
 *  their own profile in Discover, and the only thing they can do with it is
 *  book themselves.  */
function withoutMe<T extends { id: string }>(people: T[], me: string | null): T[] {
  return me ? people.filter((person) => person.id !== me) : people;
}

// The one place the coach row shape is written down. fetchPerson reads a
// single row and hands it to the same mapper, so a column added for the list
// has to land on the profile too rather than silently only on one of them.
const COACH_COLUMNS = 'user_id, headline, bio, level, price_cents, reply_time, sessions_count, rating_avg, reviews_count, boosted, user:users(name, avatar_url, profile_tags(tag)), sport:sports!coach_profiles_sport_id_fkey(name), coach_sports(position, sport:sports(name))';

export async function fetchCoaches(sort: DiscoverSort = 'rating') {
  const order =
    sort === 'price'
      ? { column: 'price_cents', ascending: true }
      : { column: 'rating_avg', ascending: false };
  const { data, error } = await supabase
    .from('coach_profiles')
    .select(COACH_COLUMNS)
    .order(order.column, { ascending: order.ascending });
  if (error) throw error;

  const coachIds = (data ?? []).map((row) => row.user_id).filter(Boolean);
  if (coachIds.length === 0) return [];

  const { data: packageRows, error: packageError } = await supabase
    .from('packages')
    .select('id, coach_id, sessions, price_cents, active')
    .in('coach_id', coachIds)
    .eq('active', true)
    .order('sessions', { ascending: true });
  if (packageError) throw packageError;

  const packagesByCoach = new Map<string, CoachPackageRow[]>();
  for (const pkg of (packageRows ?? []) as CoachPackageRow[]) {
    const list = packagesByCoach.get(pkg.coach_id) ?? [];
    list.push(pkg);
    packagesByCoach.set(pkg.coach_id, list);
  }

  const me = await meOrNull();
  return withoutMe(
    (data ?? []).map((row) => fromRemoteCoach({ ...row, packages: packagesByCoach.get(row.user_id) ?? [] })),
    me,
  );
}

// Public partner profiles share the same discovery list; no private user fields.
export async function fetchPartners(): Promise<Person[]> {
  const { data, error } = await supabase.from('partner_profiles')
    .select('user_id, level, goal, bio, looking_for, user:users(name, avatar_url, profile_tags(tag)), sport:sports(name)');
  if (error) throw error;
  const me = await meOrNull();
  return withoutMe((data ?? []).map(fromRemotePartner), me);
}

const PARTNER_COLUMNS =
  'user_id, level, goal, bio, looking_for, user:users(name, avatar_url, profile_tags(tag)), sport:sports(name)';

type RemotePartner = {
  user_id: string;
  level?: string | null;
  goal?: string | null;
  bio?: string | null;
  looking_for?: string | null;
  user?: RelatedName;
  sport?: RelatedName;
};

function fromRemotePartner(row: RemotePartner): Person {
  return {
    id: row.user_id,
    name: firstRelated(row.user)?.name ?? 'Training partner',
    avatarUrl: firstRelated(row.user)?.avatar_url,
    sport: firstRelated(row.sport)?.name ?? 'Training',
    level: row.level ?? '',
    goal: row.goal ?? undefined,
    bio: row.bio ?? '',
    tags: [...new Set([...(firstRelated(row.user)?.profile_tags ?? []).map((tag) => tag.tag), row.looking_for, row.goal].filter((tag): tag is string => Boolean(tag)))],
    rating: 0,
    reviews: 0,
    boosted: false,
    distance: Number.POSITIVE_INFINITY,
    sessions: '0',
    reply: '',
    isCoach: false,
  };
}

/** One person by id, whether or not Discover ever loaded them.
 *
 *  The people list is not a directory. It drops you from it deliberately
 *  (`withoutMe`), it is filtered and sorted for browsing, and it is empty
 *  until a Discover tab has been opened at all -- so anything that opens a
 *  profile by id off some other list (a community member, a chat, your own
 *  Profile card) was showing "no longer available" for people who plainly
 *  exist. This reads the one row instead of hoping it is in a cache.
 *
 *  Three shapes, in order: a coach, a training partner, or an account that is
 *  neither yet. The last one is not a fallback for errors -- most members have
 *  signed up without filling in either profile, and they still have a name, a
 *  photo and social links worth showing. */
export async function fetchPerson(userId: string): Promise<Person | null> {
  const [coach, partner] = await Promise.all([
    supabase.from('coach_profiles').select(COACH_COLUMNS).eq('user_id', userId).maybeSingle(),
    supabase.from('partner_profiles').select(PARTNER_COLUMNS).eq('user_id', userId).maybeSingle(),
  ]);
  if (coach.error) throw coach.error;
  if (partner.error) throw partner.error;

  if (coach.data) {
    const { data: packageRows, error: packageError } = await supabase
      .from('packages')
      .select('id, coach_id, sessions, price_cents, active')
      .eq('coach_id', userId)
      .eq('active', true)
      .order('sessions', { ascending: true });
    if (packageError) throw packageError;
    return fromRemoteCoach({ ...(coach.data as RemoteCoach), packages: (packageRows ?? []) as CoachPackageRow[] });
  }
  if (partner.data) return fromRemotePartner(partner.data as RemotePartner);

  const { data: account, error } = await supabase
    .from('users')
    .select('id, name, avatar_url, profile_tags(tag)')
    .eq('id', userId)
    .maybeSingle();
  if (error) throw error;
  if (!account) return null;
  const tags = (account.profile_tags ?? []).map((tag: { tag: string }) => tag.tag);
  return {
    id: account.id,
    name: account.name ?? 'Member',
    avatarUrl: account.avatar_url ?? undefined,
    sport: tags[0] ?? '',
    level: '',
    bio: '',
    tags,
    rating: 0,
    reviews: 0,
    boosted: false,
    distance: Number.POSITIVE_INFINITY,
    sessions: '0',
    reply: '',
    isCoach: false,
  };
}

// --- Shop marketplace: approved partner shops with active catalog items ---
export async function fetchShops() {
  const { data, error } = await supabase
    .from('shops')
    .select('id, slug, name, initials, tint, category, deal_text, rating_avg, reviews_count, products(id, name, price_cents, image_url, is_featured, position, active)')
    .eq('status', 'approved')
    .eq('is_partner', true)
    .order('rating_avg', { ascending: false });
  if (error) throw error;
  return data;
}

// --- Communities list ---
export async function fetchCommunities() {
  const { data, error } = await supabase
    .from('communities')
    .select('id, slug, name, code, tint, about, official, members_count');
  if (error) throw error;
  return data;
}

// --- Public community events, joined to their community slug and host name ---
export async function fetchEvents() {
  const { data, error } = await supabase
    .from('events')
    .select('id, community_id, subgroup_id, type, title, starts_at, when_label, location, attendees_count, community:communities(slug), host:users!events_host_id_fkey(name)')
    // An event stays listed for three hours after it starts, then drops out.
    // Label-only events (the published app's) have no time and stay.
    .or(`starts_at.gte.${new Date(Date.now() - 3 * 3600_000).toISOString()},starts_at.is.null`)
    .order('starts_at', { ascending: true, nullsFirst: false });
  if (error) throw error;
  return data;
}

export async function fetchEventSuggestions() {
  await ensureAppSession();
  const { data, error } = await supabase
    .from('event_suggestions')
    .select('id, community_id, type, title, when_label, location, status, community:communities(slug), requester:users!event_suggestions_proposed_by_fkey(name)')
    // A declined suggestion is answered; it would read as still pending.
    .neq('status', 'dismissed')
    .order('created_at', { ascending: false });
  if (error) throw error;
  return data;
}

// Fetch memberships together; a signed-out browse must not create a session.
export async function fetchMyCommunityMemberships(): Promise<{ community_id: string; role: string }[]> {
  const { data: session, error: sessionError } = await supabase.auth.getSession();
  if (sessionError) throw sessionError;
  if (!session.session) return [];
  // Memberships reference public.users.id, which can differ from the auth id.
  const me = await currentAppUserId();
  const { data, error } = await supabase
    .from('community_members')
    .select('community_id, role')
    .eq('user_id', me);
  if (error) throw error;
  return data ?? [];
}

// --- My role in a community (drives manage vs suggest UI) ---
export async function fetchMyRole(communityId: string) {
  const { data } = await supabase
    .from('community_members')
    .select('role')
    .eq('community_id', communityId)
    .maybeSingle();
  return data?.role ?? 'member';
}

export async function joinCommunity(communityId: string) {
  return callRpc<'owner' | 'admin' | 'moderator' | 'member'>('set_community_membership', {
    p_community: communityId,
    p_join: true,
  });
}

export async function leaveCommunity(communityId: string) {
  return callRpc<'owner' | 'admin' | 'moderator' | 'member'>('set_community_membership', {
    p_community: communityId,
    p_join: false,
  });
}

export async function setEventAttendance(eventId: string, going: boolean) {
  return callRpc<number>('set_event_attendance', { p_event: eventId, p_going: going });
}

/** Start a community, fully described.
 *
 *  Every field goes in the one call. Creating with a name and then PATCHing the
 *  rest would leave a half-made community in everyone's list whenever the
 *  second request failed -- named, and about nothing. The insert carries the
 *  lot or none of it.
 *
 *  The picture and the gallery are not here and cannot be: both upload into
 *  storage under the community's own uuid and the bucket policy checks the
 *  caller administers that community, so the row has to exist first. The create
 *  flow lands on the settings screen afterwards, which is where they live. */
export async function createCommunity(draft: {
  name: string;
  about?: string;
  privacy?: string;
  sportId?: string | null;
  chatMode?: string;
  socials?: {
    instagram: string | null;
    facebook: string | null;
    tiktok: string | null;
    website: string | null;
  };
}) {
  return firstRow(await callRpc<unknown[]>('create_community_with_owner', {
    p_name: draft.name,
    p_about: draft.about ?? '',
    p_privacy: draft.privacy ?? 'open',
    p_sport_id: draft.sportId ?? null,
    p_chat_mode: draft.chatMode ?? 'chatroom',
    p_instagram: draft.socials?.instagram ?? null,
    p_facebook: draft.socials?.facebook ?? null,
    p_tiktok: draft.socials?.tiktok ?? null,
    p_website: draft.socials?.website ?? null,
  }));
}

export async function updateCommunityAbout(communityId: string, about: string) {
  return firstRow(await callRpc<unknown[]>('update_community_about_by_slug', {
    p_community: communityId,
    p_about: about,
  }));
}

// --- Manager approves a suggestion -> real event (RLS: managers only) ---
export async function approveSuggestion(suggestionId: string) {
  return callRpc<string>('approve_event_suggestion', { p_suggestion: suggestionId });
}

export async function submitSportRequest(name: string, kind: string) {
  const id = await callRpc<string>('submit_sport_request', { p_name: name, p_kind: kind });
  // A second pass over the keyword trigger that already fires on this column.
  screenQuietly('sport_requests', name);
  return id;
}

export type SportRequest = {
  id: string;
  name: string;
  kind: 'sport' | 'hobby';
  votes: number | null;
};

export async function fetchPendingSportRequests(): Promise<SportRequest[]> {
  await ensureAppSession();
  const { data, error } = await supabase
    .from('sport_requests')
    .select('id, name, kind, votes')
    .eq('status', 'pending')
    .order('created_at', { ascending: true });
  if (error) throw error;
  return (data ?? []) as SportRequest[];
}

export async function decideSportRequest(id: string, status: 'approved' | 'rejected') {
  const rows = await callRpc<{ id: string; status: string }[]>('decide_sport_request', {
    p_id: id,
    p_status: status,
  });
  if (!rows?.length) {
    throw new Error('This request was already decided by someone else. Refresh requests to see the latest queue.');
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// `create_booking_for_coach` expects a users.id uuid. Coaches loaded from the
// database already carry one; the offline sample rows ('c1'…) do not, and the
// client cannot read public.users to translate them, so those are simply not
// bookable.
async function resolveCoachId(coach: { id: string; name: string }) {
  if (UUID_RE.test(coach.id)) return coach.id;
  throw new Error(`${coach.name} is not bookable yet.`);
}

/** The start of every live session this coach has from an hour ago on, as
 *  epoch milliseconds, so the picker can leave those times out. Instants only:
 *  who booked them is not anybody else's business. Empty before the migration
 *  that adds `coach_busy_times`; the server still refuses a clash. */
export async function fetchCoachBusyTimes(coachId: string): Promise<number[]> {
  if (!UUID_RE.test(coachId)) return [];
  const { data, error } = await supabase.rpc('coach_busy_times', { p_coach: coachId });
  if (error) return [];
  return ((data ?? []) as string[]).map((at) => Date.parse(at)).filter((at) => !Number.isNaN(at));
}

/** A coach's saved weekly schedule, keyed 0=Mon..6=Sun to match
 *  `coach_availability.weekday`. `null` means the coach has not set one, and
 *  then nobody can book them until they do. */
export async function fetchCoachAvailability(
  coachId: string,
): Promise<{ week: Record<number, string[]>; notes: SlotNotes } | null> {
  if (!UUID_RE.test(coachId)) return null;

  // Same 42703 dance as fetchMyWeek: one missing column takes the whole query
  // with it, and a profile that cannot show a coach's hours is worse than one
  // that shows them without the coach's comments.
  // Two calls, not one conditional column list -- see fetchMyWeek.
  const read = async (withNote: boolean) => (withNote
    ? supabase.from('coach_availability').select('weekday, slot, note').eq('coach_id', coachId)
    : supabase.from('coach_availability').select('weekday, slot').eq('coach_id', coachId));

  let { data, error } = await read(scheduleNotesSchemaReady());
  if (error && (error as { code?: string }).code === '42703') {
    markScheduleNotesSchemaMissing();
    ({ data, error } = await read(false));
  }
  if (error) throw error;
  if (!data?.length) return null;

  const week: Record<number, string[]> = {};
  const notes: SlotNotes = {};
  for (const row of data as { weekday: number; slot: string; note?: string | null }[]) {
    week[row.weekday] = [...(week[row.weekday] ?? []), row.slot];
    const note = cleanNote(row.note);
    if (note) notes[noteKey(row.weekday, row.slot)] = note;
  }
  return { week, notes };
}

export type MapPerson = {
  id: string;
  name: string;
  avatarUrl: string | null;
  role: 'coach' | 'member';
  sport: string | null;
  latitude: number;
  longitude: number;
  /** 'exact' is a pin; 'area' means the position was rounded to ~1 km by the
   *  server before we ever saw it. Shown to the viewer so a pin is not read as
   *  more precise than it is. */
  shareLevel: 'exact' | 'area';
};

/** Members who chose to appear on the map.
 *
 *  The server decides what this contains: only people who opted in, rounded to
 *  each subject's own chosen precision, with blocks honoured in both directions
 *  and the caller excluded. users.location itself stays unreadable, so this is
 *  the only route by which any position is disclosed. */
export async function fetchPeopleOnMap(): Promise<MapPerson[]> {
  await ensureAppSession();
  const { data, error } = await supabase.rpc('people_on_the_map');
  if (error) throw error;
  // The map already draws you from the device's own position. Leaving your
  // shared pin in as well puts you on the map twice, and the second one opens
  // your own profile with a Book button on it.
  const me = await meOrNull();
  return withoutMe(((data ?? []) as Record<string, unknown>[])
    .map((row) => ({
      id: String(row.id),
      name: typeof row.name === 'string' && row.name ? row.name : 'Member',
      avatarUrl: typeof row.avatar_url === 'string' ? row.avatar_url : null,
      role: row.role === 'coach' ? ('coach' as const) : ('member' as const),
      sport: typeof row.sport === 'string' ? row.sport : null,
      latitude: Number(row.latitude),
      longitude: Number(row.longitude),
      shareLevel: row.share_level === 'exact' ? ('exact' as const) : ('area' as const),
    }))
    .filter((person) => Number.isFinite(person.latitude) && Number.isFinite(person.longitude)), me);
}

export async function createBooking(
  coach: { id: string; name: string },
  scheduledFor: string,
  slotLabel: string,
  packageId?: string | null,
  // The picked slot on its own. `slotLabel` is display text the client
  // assembles ("5-session pack - July 12 - 8:00 AM"); the server checks this
  // against coach_availability, and matching a correctness rule against a
  // display string would stop enforcing the day that format changed.
  slot?: string | null,
) {
  const coachId = await resolveCoachId(coach);
  // The server refuses this too. Saying it here means the message is a
  // sentence rather than whatever a constraint violation reads like, and a
  // coach who also trains never gets that far by accident.
  if (coachId === await meOrNull()) {
    throw new Error('You cannot book a session with yourself.');
  }
  try {
    return await callRpc<string>('create_booking_for_coach', {
      p_coach: coachId,
      p_scheduled_for: scheduledFor,
      p_slot_label: slotLabel,
      p_package_id: packageId ?? null,
      p_slot: slot ?? null,
    });
  } catch (error) {
    // The clash message belongs here, not in the global error mapper. That
    // mapper turned EVERY unique violation in the app into "that slot is
    // already booked" -- including creating a community, which sent the reader
    // hunting through a calendar. Here the code can only mean one thing.
    if ((error as { code?: string } | null)?.code === '23505') {
      throw new Error('That slot is already booked. Pick another time.');
    }
    throw error;
  }
}

export async function submitShopRegistration(input: {
  shopName: string;
  category: string | null;
  categoryOther: string;
  phone: string;
  email: string;
  contactPref: string | null;
  bestTime: string;
}) {
  return callRpc<string>('submit_shop_registration', {
    p_shop_name: input.shopName,
    p_category: input.category,
    p_category_other: input.categoryOther,
    p_phone: input.phone,
    p_email: input.email,
    p_contact_pref: input.contactPref,
    p_best_time: input.bestTime,
  });
}

export async function checkoutShopOrder(shopId: string, items: CartCheckoutItem[]) {
  return callRpc<string>('checkout_shop_order', { p_shop: shopId, p_items: items });
}

// --- Shop owner adds a coupon (RLS: owner/manager of the shop) ---
export async function addCoupon(shopId: string, code: string, pct: number) {
  const { error } = await supabase
    .from('shop_coupons')
    .insert({ shop_id: shopId, code, kind: 'percent', value: pct });
  if (error) throw error;
}
// ---- account role -----------------------------------------------------------
// The role is a property of the account, not a demo switch: a designated
// platform admin outranks everything; having a coach profile enables the free
// coach tools. Legacy subscription dates must not gate the free base model.
export type AccountRole = 'USER' | 'COACH' | 'ADMIN';

/** What this account is on the platform, and whether it coaches.
 *
 *  Two separate facts. They used to be one value, and 'ADMIN' returned before
 *  the coach lookup ran -- so an admin who is also a coach was never 'COACH',
 *  and their own profile offered to make them one. Being trusted to moderate
 *  the platform says nothing about whether you teach on it.
 */
export type AccountStanding = { role: AccountRole; isCoach: boolean };

export async function fetchAccountStanding(): Promise<AccountStanding> {
  await ensureAppSession();
  // Read through the RPC, not the table: the client has no SELECT on
  // public.users (it holds emails and is_admin), and must not get one.
  const role = await callRpc<string>('my_account_role');
  const admin = role === 'ADMIN';

  const { data: session } = await supabase.auth.getSession();
  if (!session.session?.user || session.session.user.is_anonymous) {
    return { role: admin ? 'ADMIN' : 'USER', isCoach: false };
  }

  const me = await currentAppUserId();
  const { data: coach, error } = await supabase.from('coach_profiles').select('user_id').eq('user_id', me).maybeSingle();
  if (error) throw error;
  const isCoach = Boolean(coach);
  // 'COACH' is kept for anyone reading the single value, but it is the weaker
  // of the two: admin wins the badge, and `isCoach` is what coaching UI asks.
  return { role: admin ? 'ADMIN' : isCoach ? 'COACH' : 'USER', isCoach };
}

export type PackageUsage = Record<string, { used: number; total: number }>;

// Purchased totals survive listing edits. Null means unknown, while an empty
// map means the read succeeded and this client has no purchased balances.
export async function fetchPackageUsage(): Promise<PackageUsage | null> {
  try {
    await ensureAppSession();
    const me = await currentAppUserId();
    const { data, error } = await supabase
      .from('client_package_balances')
      .select('package_id, used, total')
      .eq('client_id', me);
    if (error) throw error;
    const out: PackageUsage = {};
    for (const row of (data ?? []) as { package_id: string | null; used: number; total: number }[]) {
      if (row.package_id) out[row.package_id] = { used: row.used, total: row.total };
    }
    return out;
  } catch {
    return null;
  }
}
