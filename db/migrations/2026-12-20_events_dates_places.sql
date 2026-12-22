-- Events get a real start time, a choice of on site or online, and their
-- privacy at the moment they are made. Run after 2026-12-20_security_hardening.
--
-- The published app keeps calling create_event_for_community and
-- submit_event_suggestion_for_community with a written label. Those two stay,
-- with the same arguments and the same answer; the new app calls create_event
-- and suggest_event.

-- 1. Columns ------------------------------------------------------------------
--
-- No coordinates: Google lets a place id be kept, and latitude and longitude
-- from Places for 30 days only (Maps Service Specific Terms, A.3 and B.15.3).
-- The id is enough to open the place in Google Maps.
alter table public.events
  add column if not exists mode text not null default 'onsite' check (mode in ('onsite', 'online')),
  add column if not exists place_id text check (length(place_id) <= 400),
  add column if not exists address text check (length(address) <= 400),
  add column if not exists online_platform text;

alter table public.event_suggestions
  add column if not exists starts_at timestamptz,
  add column if not exists mode text not null default 'onsite' check (mode in ('onsite', 'online')),
  add column if not exists place_id text check (length(place_id) <= 400),
  add column if not exists address text check (length(address) <= 400),
  add column if not exists online_platform text;

-- The join link is not on events, because anybody can read a public event.
create table if not exists public.event_links (
  event_id uuid primary key references public.events (id) on delete cascade,
  join_url text not null check (public.is_web_url(join_url))
);
alter table public.event_links enable row level security;
revoke all on public.event_links from anon, authenticated;
grant select, insert, update, delete on public.event_links to authenticated;

drop policy if exists event_links_read on public.event_links;
create policy event_links_read on public.event_links for select to authenticated using (
  exists (select 1 from public.event_attendees a
           where a.event_id = event_links.event_id
             and a.user_id = private.current_app_user()
             and a.payment in ('not_required', 'paid')));

drop policy if exists event_links_manage on public.event_links;
create policy event_links_manage on public.event_links for all to authenticated using (
  exists (select 1 from public.events e
           where e.id = event_links.event_id
             and private.can_manage_community(private.current_app_user(), e.community_id))
) with check (
  exists (select 1 from public.events e
           where e.id = event_links.event_id and e.mode = 'online'
             and private.can_manage_community(private.current_app_user(), e.community_id)));

-- 2. What has to agree on an event and on a suggestion ------------------------

create or replace function private.event_when(p_at timestamptz)
returns text language sql stable set search_path to '' as $f$
  select to_char(p_at at time zone 'Asia/Beirut', 'DY FMDD MON · FMHH12:MI AM') $f$;

create or replace function private.event_facts()
returns trigger language plpgsql security definer
set search_path to 'public', 'private' as $f$
begin
  if new.starts_at is not null then
    -- Only for somebody using the app: a wrong date can still be put right by
    -- hand from the database.
    if (tg_op = 'INSERT' or new.starts_at is distinct from old.starts_at)
       and new.starts_at <= now() and current_app_user() is not null then
      raise exception 'Choose a time that has not passed yet.' using errcode = 'check_violation';
    end if;
    -- Every list shows the label, so it always says what starts_at says.
    new.when_label := private.event_when(new.starts_at);
  end if;

  if new.mode = 'online' then
    new.online_platform := left(nullif(btrim(new.online_platform), ''), 60);
    if new.online_platform is null then
      raise exception 'Say which platform it is on.' using errcode = 'check_violation';
    end if;
    new.location := new.online_platform;
    new.place_id := null;
  else
    new.online_platform := null;
    -- A new place name without a new place id was typed by hand. The old id
    -- would open the wrong place.
    if tg_op = 'UPDATE' and new.location is distinct from old.location
       and new.place_id is not distinct from old.place_id then
      new.place_id := null;
    end if;
    if tg_op = 'UPDATE' and tg_table_name = 'events' and old.mode = 'online' then
      delete from event_links where event_id = new.id;
    end if;
  end if;
  if new.place_id is null then new.address := null; end if;
  return new;
end $f$;

drop trigger if exists trg_event_facts on public.events;
create trigger trg_event_facts before insert or update on public.events
  for each row execute function private.event_facts();
drop trigger if exists trg_event_facts on public.event_suggestions;
create trigger trg_event_facts before insert or update on public.event_suggestions
  for each row execute function private.event_facts();

-- 3. Making an event ----------------------------------------------------------

-- The one insert behind create, the old create, and approve. It checks nothing
-- about the caller: the three functions below do.
create or replace function private.add_event(
  p_comm uuid, p_type text, p_title text, p_starts_at timestamptz, p_when_label text,
  p_privacy text, p_mode text, p_location text, p_place_id text, p_address text,
  p_platform text, p_host uuid, p_created_by uuid)
returns uuid language plpgsql security definer
set search_path to 'public', 'private' as $f$
declare v_event uuid;
begin
  if nullif(btrim(p_title), '') is null then raise exception 'An event needs a title.'; end if;
  if p_privacy is not null and p_privacy not in ('public', 'members', 'invite') then
    raise exception 'Choose who can see this event.';
  end if;
  insert into events (community_id, type, title, starts_at, when_label, privacy, mode,
                      location, place_id, address, online_platform, host_id, created_by, attendees_count)
  values (
    p_comm,
    case when lower(coalesce(p_type, '')) = 'event' then 'event' else 'meetup' end::event_type,
    btrim(p_title), p_starts_at, p_when_label,
    -- A closed community does not announce its events to everybody by default.
    coalesce(p_privacy, (select case when privacy = 'closed' then 'members' else 'public' end
                           from communities where id = p_comm))::event_privacy,
    coalesce(p_mode, 'onsite'), coalesce(nullif(btrim(p_location), ''), 'TBD'),
    nullif(btrim(p_place_id), ''), nullif(btrim(p_address), ''), p_platform,
    p_host, p_created_by, 1)
  returning id into v_event;
  insert into event_attendees (event_id, user_id) values (v_event, p_host) on conflict do nothing;
  return v_event;
end $f$;

create or replace function public.create_event(
  p_community text, p_type text, p_title text, p_starts_at timestamptz,
  p_privacy text default null, p_mode text default 'onsite', p_location text default null,
  p_place_id text default null, p_address text default null, p_platform text default null,
  p_join_url text default null)
returns setof public.events language plpgsql security definer
set search_path to 'public', 'private' as $f$
declare
  v_user uuid := require_app_user();
  v_comm uuid := resolve_community(p_community);
  v_link text := nullif(btrim(p_join_url), '');
  v_event uuid;
begin
  if not can_manage_community(v_user, v_comm) then
    raise exception 'Only an admin or moderator can add an event here.' using errcode = 'insufficient_privilege';
  end if;
  if p_starts_at is null then raise exception 'Choose a day and a time.'; end if;
  if v_link is not null and not is_web_url(v_link) then
    raise exception 'The join link has to start with https://';
  end if;
  v_event := add_event(v_comm, p_type, p_title, p_starts_at, null, p_privacy, p_mode, p_location,
                       p_place_id, p_address, p_platform, v_user, v_user);
  if v_link is not null and p_mode = 'online' then
    insert into event_links (event_id, join_url) values (v_event, v_link);
  end if;
  return query select * from events where id = v_event;
end $f$;

create or replace function private.create_event_for_community(
  p_community text, p_type text, p_title text, p_when_label text, p_location text default 'TBD')
returns table (id uuid, community_slug text, subgroup_id uuid, type event_type, title text,
               when_label text, location text, attendees_count integer, host_name text)
language plpgsql security definer set search_path to 'private', 'public', 'extensions' as $f$
declare v_user uuid := require_app_user(); v_comm uuid := resolve_community(p_community); v_event uuid;
begin
  if not can_manage_community(v_user, v_comm) then raise exception 'not authorized to manage this community'; end if;
  v_event := add_event(v_comm, p_type, p_title, null, p_when_label, null, 'onsite', p_location,
                       null, null, null, v_user, v_user);
  return query
    select e.id, c.slug, e.subgroup_id, e.type, e.title, e.when_label, e.location, e.attendees_count, u.name
    from events e join communities c on c.id = e.community_id left join users u on u.id = e.host_id
    where e.id = v_event;
end $f$;

-- 4. Suggesting one, and the answer -------------------------------------------

-- The app's notification rows: what to say, and what a tap opens.
create or replace function private.notify(p_user uuid, p_title text, p_body text, p_kind text, p_id text)
returns void language sql security definer set search_path to 'public' as $f$
  insert into notifications (user_id, type, title, body, data)
  values (p_user, 'system', p_title, p_body, jsonb_build_object('kind', p_kind, 'id', p_id)) $f$;

create or replace function private.notify_managers(
  p_comm uuid, p_except uuid, p_title text, p_body text, p_kind text)
returns void language sql security definer set search_path to 'public', 'private' as $f$
  select private.notify(m.user_id, p_title, p_body, p_kind, c.slug)
    from community_members m join communities c on c.id = m.community_id
   where m.community_id = p_comm and m.role in ('owner', 'admin', 'moderator')
     and m.user_id <> p_except $f$;

create or replace function private.event_suggestions_notify()
returns trigger language plpgsql security definer set search_path to 'public', 'private' as $f$
begin
  perform notify_managers(new.community_id, new.proposed_by,
    coalesce((select name from users where id = new.proposed_by), 'A member') || ' suggested an event',
    concat_ws(' · ', new.title, new.when_label), 'community');
  return new;
end $f$;
drop trigger if exists trg_event_suggestions_notify on public.event_suggestions;
create trigger trg_event_suggestions_notify after insert on public.event_suggestions
  for each row execute function private.event_suggestions_notify();

create or replace function public.suggest_event(
  p_community text, p_type text, p_title text, p_starts_at timestamptz,
  p_mode text default 'onsite', p_location text default null, p_place_id text default null,
  p_address text default null, p_platform text default null)
returns setof public.event_suggestions language plpgsql security definer
set search_path to 'public', 'private' as $f$
declare v_user uuid := require_app_user(); v_comm uuid := resolve_community(p_community); v_id uuid;
begin
  if not is_community_member(v_user, v_comm) then
    raise exception 'Join this community before suggesting an event.' using errcode = 'insufficient_privilege';
  end if;
  if p_starts_at is null then raise exception 'Choose a day and a time.'; end if;
  if nullif(btrim(p_title), '') is null then raise exception 'An event needs a title.'; end if;
  insert into event_suggestions (community_id, type, title, starts_at, mode, location, place_id,
                                 address, online_platform, proposed_by)
  values (v_comm, case when lower(coalesce(p_type, '')) = 'event' then 'event' else 'meetup' end::event_type,
          btrim(p_title), p_starts_at, coalesce(p_mode, 'onsite'), coalesce(nullif(btrim(p_location), ''), 'TBD'),
          nullif(btrim(p_place_id), ''), nullif(btrim(p_address), ''), p_platform, v_user)
  returning id into v_id;
  return query select * from event_suggestions where id = v_id;
end $f$;

create or replace function private.approve_event_suggestion(p_suggestion uuid)
returns uuid language plpgsql security definer
set search_path to 'private', 'public', 'extensions' as $f$
declare v_me uuid := require_app_user(); s event_suggestions; v_host uuid; v_event uuid;
begin
  -- Locked, so two quick taps cannot make two events.
  select * into s from event_suggestions where id = p_suggestion and status = 'pending' for update;
  if s.id is null then raise exception 'suggestion not found or already handled'; end if;
  if not can_manage_community(v_me, s.community_id) then
    raise exception 'not authorized to manage this community';
  end if;
  -- It is the event of whoever proposed it, unless they have left since.
  v_host := case when is_community_member(s.proposed_by, s.community_id) then s.proposed_by else v_me end;
  v_event := add_event(s.community_id, s.type::text, s.title, s.starts_at, s.when_label, null, s.mode,
                       s.location, s.place_id, s.address, s.online_platform, v_host, v_me);
  update event_suggestions set status = 'approved', reviewed_by = v_me, event_id = v_event where id = s.id;
  if s.proposed_by is not null and s.proposed_by <> v_me then
    perform notify(s.proposed_by, 'Your event was approved', concat_ws(' · ', s.title, s.when_label),
                   'event', v_event::text);
  end if;
  return v_event;
end $f$;

create or replace function public.decline_event_suggestion(p_suggestion uuid)
returns void language plpgsql security definer set search_path to 'public', 'private' as $f$
declare v_me uuid := require_app_user(); s event_suggestions;
begin
  select * into s from event_suggestions where id = p_suggestion and status = 'pending' for update;
  if s.id is null then raise exception 'That suggestion has already been answered.'; end if;
  if not can_manage_community(v_me, s.community_id) then
    raise exception 'Only an admin or moderator can answer that.' using errcode = 'insufficient_privilege';
  end if;
  update event_suggestions set status = 'dismissed', reviewed_by = v_me where id = s.id;
  if s.proposed_by is not null and s.proposed_by <> v_me then
    perform notify(s.proposed_by, 'Your event suggestion was not added', s.title, 'community',
                   (select slug from communities where id = s.community_id));
  end if;
end $f$;

-- 5. Going, changing, cancelling ----------------------------------------------

create or replace function public.rsvp_to_event(p_event uuid, p_going boolean)
returns table (attendees integer, payment attendance_payment, owed_cents integer)
language plpgsql security definer set search_path to 'public' as $f$
declare
  v_user uuid := require_app_user();
  v_event events;
  v_existing event_attendees;
  v_payment attendance_payment;
  v_rows int;
begin
  select * into v_event from events where id = p_event for update;
  if v_event.id is null then
    raise exception 'That event no longer exists.' using errcode = 'no_data_found';
  end if;
  -- Only to join. Somebody who has left the community can still come off it.
  if p_going and not can_see_event(v_user, v_event) then
    raise exception 'That event is not open to you.' using errcode = 'insufficient_privilege';
  end if;

  select * into v_existing from event_attendees
   where event_id = p_event and user_id = v_user;

  if not p_going then
    if v_existing.user_id is not null and v_event.starts_at <= now() then
      raise exception 'This event has already started.';
    end if;
    if v_existing.user_id is not null and v_existing.payment = 'paid' then
      update event_attendees set payment = 'refunded'
       where event_id = p_event and user_id = v_user;
      update events set attendees_count = greatest(0, attendees_count - 1) where id = p_event;
    else
      delete from event_attendees where event_id = p_event and user_id = v_user;
      get diagnostics v_rows = row_count;
      if v_rows > 0 and attendance_is_confirmed(coalesce(v_existing.payment, 'not_required')) then
        update events set attendees_count = greatest(0, attendees_count - 1) where id = p_event;
      end if;
    end if;
    update event_invitations set status = 'rejected', responded_at = now()
     where event_id = p_event and user_id = v_user and status <> 'rejected';
    return query
      select e.attendees_count, 'not_required'::attendance_payment, 0 from events e where e.id = p_event;
    return;
  end if;

  if v_existing.user_id is not null and v_existing.payment in ('not_required', 'paid', 'pending') then
    return query
      select e.attendees_count, v_existing.payment,
             case when v_existing.payment = 'pending' then v_existing.fee_cents else 0 end
        from events e where e.id = p_event;
    return;
  end if;

  if v_event.starts_at <= now() then
    raise exception 'This event has already started.';
  end if;

  v_payment := case when coalesce(v_event.fee_cents, 0) > 0
                    then 'pending'::attendance_payment
                    else 'not_required'::attendance_payment end;
  if v_payment = 'pending' and private.payments_enabled('event') and exists (
       select 1 from community_members cm
        where cm.community_id = v_event.community_id and cm.role = 'owner' and cm.user_id = v_user) then
    v_payment := 'not_required';
  end if;

  insert into event_attendees (event_id, user_id, payment, fee_cents)
  values (p_event, v_user, v_payment, coalesce(v_event.fee_cents, 0))
  on conflict (event_id, user_id) do update
    set payment = excluded.payment, fee_cents = excluded.fee_cents;

  if attendance_is_confirmed(v_payment) then
    update events set attendees_count = attendees_count + 1 where id = p_event;
  end if;
  -- Saying yes on the event page answers the invitation too.
  update event_invitations set status = 'approved', responded_at = now()
   where event_id = p_event and user_id = v_user and status <> 'approved';

  return query
    select e.attendees_count, v_payment,
           case when v_payment = 'pending' then coalesce(v_event.fee_cents, 0) else 0 end
      from events e where e.id = p_event;
end $f$;

create or replace function private.events_notify_change()
returns trigger language plpgsql security definer set search_path to 'public', 'private' as $f$
begin
  if coalesce(new.starts_at, now()) < now() then return null; end if;
  perform notify(a.user_id, new.title || ' has changed', concat_ws(' · ', new.when_label, new.location),
                 'event', new.id::text)
     from event_attendees a
    where a.event_id = new.id and a.payment <> 'refunded'
      and a.user_id is distinct from current_app_user();
  return null;
end $f$;
drop trigger if exists trg_events_notify_change on public.events;
create trigger trg_events_notify_change after update on public.events
  for each row when ((old.starts_at, old.when_label, old.location, old.address)
                     is distinct from (new.starts_at, new.when_label, new.location, new.address))
  execute function private.events_notify_change();

create or replace function public.delete_event(p_event uuid)
returns boolean language plpgsql security definer set search_path to 'public' as $f$
declare v_actor uuid := require_app_user(); v_event events;
begin
  select * into v_event from events where id = p_event for update;
  if v_event.id is null then
    -- Already gone. Saying so as an error would make a double tap look like a
    -- failure when the outcome is exactly what was asked for.
    return true;
  end if;
  if not private.can_manage_community(v_actor, v_event.community_id) then
    raise exception 'Only an admin or moderator of this community can delete an event.'
      using errcode = 'insufficient_privilege';
  end if;

  if coalesce(v_event.starts_at, now()) >= now() then
    perform private.notify(a.user_id, v_event.title || ' was cancelled', v_event.when_label, 'community',
                           (select slug from communities where id = v_event.community_id))
       from event_attendees a
      where a.event_id = p_event and a.payment <> 'refunded' and a.user_id <> v_actor;
  end if;
  update event_suggestions set event_id = null where event_id = p_event;
  delete from events where id = p_event;
  return true;
end $f$;

-- Followers hear about an event only if they may see it.
create or replace function public.notify_followers_of_event()
returns trigger language plpgsql security definer
set search_path to 'public', 'private', 'extensions' as $f$
declare v_actor uuid; v_host text;
begin
  v_actor := coalesce(new.host_id, new.created_by);
  if v_actor is null then return new; end if;
  select name into v_host from users where id = v_actor;

  insert into notifications (user_id, type, title, body, data)
  select f.follower_id,
         'follow_activity'::notif_type,
         coalesce(v_host, 'Someone you follow') || ' added an event',
         new.title,
         jsonb_build_object('kind', 'event', 'id', new.id)
    from follows f
   where f.subject_id = v_actor
     -- Never notify someone about their own action.
     and f.follower_id <> v_actor
     and private.user_can_see_event(f.follower_id, new)
     -- A block already removes the follow, but a row could predate the block.
     and not exists (
       select 1 from user_blocks b
        where (b.blocker_id = f.follower_id and b.blocked_id = f.subject_id)
           or (b.blocker_id = f.subject_id and b.blocked_id = f.follower_id));
  return new;
end $f$;

create or replace function public.event_invitations_notify()
returns trigger language plpgsql security definer set search_path to 'public' as $f$
declare v_title text; v_comm text;
begin
  select e.title, c.name into v_title, v_comm
    from events e join communities c on c.id = e.community_id
   where e.id = new.event_id;
  perform private.notify(new.user_id,
    'You are invited to ' || coalesce(v_title, 'an event'),
    coalesce(v_comm, 'A community') || ' invited you. Tap to see the details.',
    'event', new.event_id::text);
  return new;
end $f$;

-- 6. Place search -------------------------------------------------------------
--
-- Every lookup costs money at Google, so each person gets a daily allowance.
-- The places edge function asks for it as the signed-in person.
create table if not exists public.place_lookups (
  user_id uuid not null references public.users (id) on delete cascade,
  day date not null default current_date,
  used int not null default 1,
  primary key (user_id, day)
);
alter table public.place_lookups enable row level security;
revoke all on public.place_lookups from anon, authenticated;

create or replace function public.take_place_lookup()
returns boolean language plpgsql security definer set search_path to 'public', 'private' as $f$
declare v_me uuid := current_app_user(); v_used int;
begin
  if v_me is null then raise exception 'Sign in first.' using errcode = 'insufficient_privilege'; end if;
  delete from place_lookups where user_id = v_me and day < current_date;
  insert into place_lookups as l (user_id) values (v_me)
  on conflict (user_id, day) do update set used = l.used + 1
  returning used into v_used;
  return v_used <= 200;
end $f$;

-- 7. Who may do what directly -------------------------------------------------

-- Events are made and deleted through the functions above. The settings page
-- writes the columns a manager may change; the counts and the owner are not
-- among them.
revoke insert, update, delete on public.events from anon, authenticated;
grant update (type, title, starts_at, when_label, mode, location, place_id, address, online_platform,
              description, cover_url, privacy, invite_policy, fee_cents)
  on public.events to authenticated;

-- A suggestion could be sent in somebody else's name, or already approved.
revoke insert, update, delete on public.event_suggestions from anon, authenticated;

-- Moving an invitation to another event opened that event.
revoke insert, update, delete on public.event_invitations from anon;
revoke insert, update on public.event_invitations from authenticated;
grant insert (event_id, user_id, invited_by, note), update (status, responded_at)
  on public.event_invitations to authenticated;
alter policy eventinv_answer on public.event_invitations
  using (user_id = private.current_app_user())
  with check (user_id = private.current_app_user());
alter policy eventinv_send on public.event_invitations
  with check (invited_by = private.current_app_user()
              and public.can_invite_to_event(private.current_app_user(), event_id)
              and not public.is_blocked_with(user_id));

-- What somebody owes for an event is between them and the people running it.
alter policy attend_read on public.event_attendees using (
  user_id = private.current_app_user()
  or exists (select 1 from public.events e
              where e.id = event_attendees.event_id
                and private.can_manage_community(private.current_app_user(), e.community_id)));

-- Points are for money that moved through the app. A manager could set a fee,
-- mark it paid by hand, and mint them.
create or replace function public.mark_event_payment_settled(
  p_event uuid, p_user uuid, p_reference text, p_amount_cents integer)
returns attendance_payment language plpgsql security definer set search_path to 'public' as $f$
declare v_row event_attendees; v_points int;
begin
  select * into v_row from event_attendees where event_id = p_event and user_id = p_user;
  if v_row.user_id is null then
    raise exception 'No RSVP to settle for that person and event.'
      using errcode = 'no_data_found';
  end if;

  if v_row.payment = 'paid' then
    return 'paid'::attendance_payment;
  end if;

  update event_attendees
     set payment = 'paid', paid_at = now(), payment_ref = p_reference
   where event_id = p_event and user_id = p_user;

  update events set attendees_count = attendees_count + 1 where id = p_event;

  v_points := loyalty_points_for_spend(coalesce(p_amount_cents, 0));
  if v_points > 0 then
    perform award_loyalty(p_user, v_points, 'Event fee');
  end if;

  return 'paid'::attendance_payment;
end $f$;

-- 8. Execute rights -----------------------------------------------------------

revoke execute on function
  private.event_when(timestamptz), private.event_facts(),
  private.add_event(uuid, text, text, timestamptz, text, text, text, text, text, text, text, uuid, uuid),
  private.notify(uuid, text, text, text, text),
  private.notify_managers(uuid, uuid, text, text, text),
  private.event_suggestions_notify(), private.events_notify_change()
from public, anon, authenticated;

revoke execute on function
  public.create_event(text, text, text, timestamptz, text, text, text, text, text, text, text),
  public.suggest_event(text, text, text, timestamptz, text, text, text, text, text),
  public.decline_event_suggestion(uuid), public.take_place_lookup()
from public, anon;
grant execute on function
  public.create_event(text, text, text, timestamptz, text, text, text, text, text, text, text),
  public.suggest_event(text, text, text, timestamptz, text, text, text, text, text),
  public.decline_event_suggestion(uuid), public.take_place_lookup()
to authenticated;
