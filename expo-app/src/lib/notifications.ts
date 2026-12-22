// Notification inbox + abuse reports. Both tables are client-owned rows gated
// by `user_id = current_app_user()` / `reporter_id = current_app_user()`, so
// they are read and written directly rather than through an RPC.
import { currentAppUserId, isPersistedId, relativeWhen } from './chat';
import { supabase } from './supabase';
import { EventItem } from '../state/models';
import { useStore } from '../state/store';

/** Mirrors the `notif_type` enum in db/schema.sql. */
export type NotificationType =
  | 'platform_update'
  | 'daily_plan'
  | 'booking'
  | 'partner_nearby'
  | 'system'
  | 'follow_activity'
  | 'partner_session'
  | 'message';

/** What a tap opens. Written by the database triggers as `{kind, id}`; a
 *  message row also carries `conversation_id` from before. */
export type NotificationTarget = {
  kind?: string;
  id?: string;
  conversation_id?: string;
};

export type AppNotification = {
  id: string;
  type: NotificationType;
  title: string;
  body: string | null;
  read: boolean;
  createdAt: string;
  whenLabel: string;
  data: NotificationTarget | null;
};

type NotificationRow = {
  id: string;
  type: NotificationType;
  title: string;
  body: string | null;
  read: boolean;
  created_at: string;
  data: NotificationTarget | null;
};

const INBOX_PAGE = 50;

export async function fetchNotifications(limit = INBOX_PAGE): Promise<AppNotification[]> {
  await currentAppUserId();
  // No `.eq('user_id', me)` needed — the notif_self policy already scopes the
  // read, and filtering again would only duplicate it.
  const { data, error } = await supabase
    .from('notifications')
    .select('id, type, title, body, read, created_at, data')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) throw error;
  return ((data ?? []) as NotificationRow[]).map((n) => ({
    id: n.id,
    type: n.type,
    title: n.title,
    body: n.body,
    read: n.read,
    createdAt: n.created_at,
    whenLabel: relativeWhen(n.created_at),
    data: n.data && typeof n.data === 'object' ? n.data : null,
  }));
}

export async function markNotificationRead(id: string) {
  await currentAppUserId();
  const { error } = await supabase.from('notifications').update({ read: true }).eq('id', id);
  if (error) throw error;
}

export async function markAllNotificationsRead() {
  const me = await currentAppUserId();
  // `.eq('read', false)` keeps the statement from rewriting rows that are
  // already read; the user_id filter is what makes the UPDATE well-formed for
  // PostgREST, which refuses an unfiltered bulk update.
  const { error } = await supabase
    .from('notifications')
    .update({ read: true })
    .eq('user_id', me)
    .eq('read', false);
  if (error) throw error;
}

/** The screen a notification is about, or null when it is about nothing that
 *  opens. Pure, so the list and a push agree on where a tap goes. */
export function notificationScreen(
  type: string | undefined, data: NotificationTarget | null | undefined,
): { overlay: string; id?: string } | null {
  const id = data?.id ?? data?.conversation_id;
  switch (data?.kind ?? (data?.conversation_id ? 'conversation' : undefined)) {
    case 'conversation': return id ? { overlay: 'conversation', id } : null;
    case 'event': return id ? { overlay: 'event', id } : null;
    case 'community': return id ? { overlay: 'communityProfile', id } : null;
    case 'community_chat': return id ? { overlay: 'communityChat', id } : null;
    case 'community_requests': return id ? { overlay: 'editCommunity', id } : null;
    default: break;
  }
  // Booking rows carry no ids yet; their list is the nearest true answer.
  if (type === 'booking' || type === 'partner_session') return { overlay: 'bookings' };
  return null;
}

/** An event the lists have not loaded: from a push, or after it scrolled off. */
async function loadEvent(id: string): Promise<boolean> {
  const s = useStore.getState();
  if (s.allEvents().some((event) => event.id === id)) return true;
  const { data } = await supabase
    .from('events')
    .select('id, community_id, subgroup_id, type, title, when_label, location, attendees_count, community:communities(slug), host:users!events_host_id_fkey(name)')
    .eq('id', id).maybeSingle();
  if (!data) return false;
  const row = data as unknown as {
    id: string; community_id: string; subgroup_id: string | null; type: string; title: string;
    when_label: string | null; location: string | null; attendees_count: number | null;
    community: { slug: string } | null; host: { name: string } | null;
  };
  const event: EventItem = {
    id: row.id,
    communityId: row.community?.slug ?? row.community_id,
    subId: row.subgroup_id,
    type: row.type === 'event' ? 'Event' : 'Meetup',
    title: row.title,
    whenLabel: row.when_label ?? 'Upcoming',
    loc: row.location ?? 'TBD',
    attendees: row.attendees_count ?? 0,
    host: row.host?.name ?? '',
  };
  useStore.setState((state) => ({ remoteEvents: [...state.remoteEvents, event] }));
  return true;
}

/** Open what a notification is about and mark it read. Used by the inbox and
 *  by a tapped push, so both lead to the same page. */
export async function openNotification(
  row: { id?: string; type?: string; read?: boolean; data?: NotificationTarget | null },
): Promise<void> {
  if (row.id && !row.read) await markNotificationRead(row.id).catch(() => {});
  const target = notificationScreen(row.type, row.data);
  if (!target) return;
  const s = useStore.getState();
  switch (target.overlay) {
    case 'conversation': s.openChat(target.id!); return;
    case 'event':
      // Gone or hidden: the event page says it is no longer listed.
      await loadEvent(target.id!).catch(() => false);
      useStore.getState().openEvent(target.id!);
      return;
    case 'bookings': s.openBookings(); return;
    default: s.openOverlay(target.overlay, { communityId: target.id! });
  }
}

/** Drives the tab-bar dot. Uses a HEAD count so no rows cross the wire. */
export async function unreadNotificationCount() {
  await currentAppUserId();
  const { count, error } = await supabase
    .from('notifications')
    .select('id', { count: 'exact', head: true })
    .eq('read', false);
  if (error) throw error;
  return count ?? 0;
}

// ---- abuse reports ---------------------------------------------------------

export const REPORT_REASONS = [
  'Harassment or abuse',
  'Spam or scam',
  'Fake profile',
  'Unsafe behaviour',
  'Something else',
] as const;

export type ReportReason = (typeof REPORT_REASONS)[number];

/**
 * Files a moderation case against another member. `status` defaults to 'open'
 * server-side, which is exactly what the admin console lists — so the
 * confirmation the user sees is true.
 *
 * No `.select()` on the way out: `report_ins` grants INSERT only, and reading
 * the row back is admin-gated, so asking for a representation would fail RLS.
 */
export async function submitReport(subjectId: string, reason: string, summary: string) {
  const me = await currentAppUserId();
  if (!isPersistedId(subjectId)) {
    throw new Error('This profile is not available for reports.');
  }
  const { error } = await supabase.from('reports').insert({
    reporter_id: me,
    subject_id: subjectId,
    reason,
    summary: summary.trim() || null,
  });
  if (error) throw error;
}
