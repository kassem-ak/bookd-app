-- What the security audit of 2026-12-20 found in shared pieces. Anything that
-- belongs to one feature is in that feature's own migration.

-- 1. Functions the signed-out app never calls. Each one already refuses a
--    caller without an account; this stops them being reachable at all.
revoke execute on function
  public.community_messages_notify(), public.notify_session_confirmation()
from public, anon, authenticated;

revoke execute on function
  public.decide_join_request(uuid, boolean),
  public.remove_community_member(uuid, uuid),
  public.request_community_membership(text, text),
  public.rsvp_to_event(uuid, boolean),
  public.set_community_membership(text, boolean),
  public.set_event_attendance(uuid, boolean),
  public.settle_event_payment_by_hand(uuid, uuid)
from public, anon;

alter function public.beirut_day(timestamptz) set search_path = public;
alter function public.money_text(bigint) set search_path = public;
alter function public.pct_text(integer) set search_path = public;
alter function public.rate_label(text) set search_path = public;
alter function public.rate_applies_to(text) set search_path = public;
alter function private.ledger_append_only() set search_path = public;

-- 2. can_see_event and can_invite_to_event took any member's id from anybody,
--    so a stranger could ask whether a given person belongs to a closed
--    community. Row policies use both, so the grants stay and the answer is
--    limited to the caller. Server code that has to ask about somebody else
--    (who to notify) uses the private one, which REST does not expose.
create or replace function private.user_can_see_event(p_user uuid, p_event public.events)
returns boolean language sql stable security definer
set search_path to 'private', 'public', 'extensions' as $f$
  select case p_event.privacy
    when 'public' then true
    when 'members' then exists (
      select 1 from community_members m
      where m.community_id = p_event.community_id and m.user_id = p_user)
    when 'invite' then exists (
      select 1 from community_members m
      where m.community_id = p_event.community_id and m.user_id = p_user
        and m.role in ('owner', 'admin', 'moderator'))
      or exists (
      select 1 from event_invitations i
      where i.event_id = p_event.id and i.user_id = p_user)
  end $f$;
revoke all on function private.user_can_see_event(uuid, public.events) from public, anon, authenticated;

create or replace function public.can_see_event(p_user uuid, p_event public.events)
returns boolean language sql stable security definer
set search_path to 'private', 'public', 'extensions' as $f$
  select p_event.privacy = 'public'
      or (p_user = current_app_user() and private.user_can_see_event(p_user, p_event)) $f$;

create or replace function public.can_invite_to_event(p_user uuid, p_event uuid)
returns boolean language sql stable security definer
set search_path to 'private', 'public', 'extensions' as $f$
  select p_user = current_app_user() and exists (
    select 1 from events e
      join community_members m on m.community_id = e.community_id and m.user_id = p_user
     where e.id = p_event
       and (e.invite_policy = 'members' or m.role in ('owner', 'admin', 'moderator'))) $f$;

-- 3. Names, cities and social links of every member were readable with the
--    public key alone. Nothing shown before sign-in needs them.
revoke select on public.users from anon;

-- 4. Old unguarded copies. Nothing calls them, and the membership one would
--    put somebody straight into a closed community.
drop function if exists private.set_community_membership(text, boolean);
drop function if exists private.set_event_attendance(uuid, boolean);

-- 5. A new table was writable by every client until somebody remembered to
--    close it. From here a migration has to grant what it means to.
alter default privileges for role postgres in schema public
  revoke insert, update, delete on tables from anon, authenticated;
