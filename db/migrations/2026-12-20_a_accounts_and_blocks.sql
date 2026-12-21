-- Banned, suspended and blocked accounts.
--
-- 1. require_app_user() answered for anybody with a row in users. A banned or
--    suspended person, or one outside the allowed region, kept the booking,
--    chat, community and refund functions. It now asks current_app_user().
-- 2. Their coach and partner profiles stayed listed, on the map and bookable.
-- 3. A blocked person could still book, request or spend a pack.

create or replace function public.require_app_user()
 returns uuid
 language plpgsql
 stable security definer
 set search_path to 'public', 'private', 'extensions'
as $function$
declare v_user uuid := private.current_app_user();
begin
  if v_user is null then
    raise exception 'signed-in app user required';
  end if;
  return v_user;
end $function$;

-- May other members see and book this account? A suspension that has run out
-- counts as active, the same as in current_app_user().
create or replace function private.is_active_member(p_user uuid)
 returns boolean
 language sql
 stable security definer
 set search_path to 'public'
as $function$
  select exists (
    select 1 from users
     where id = p_user
       and deleted_at is null
       and (account_state = 'active'
            or (account_state = 'suspended' and suspended_until <= now())));
$function$;
revoke all on function private.is_active_member(uuid) from public;
-- Read policies run as the reader, signed in or not.
grant execute on function private.is_active_member(uuid) to anon, authenticated, service_role;

drop policy if exists coach_read on public.coach_profiles;
create policy coach_read on public.coach_profiles for select
  using (user_id = private.current_app_user() or private.is_active_member(user_id));

drop policy if exists partner_read on public.partner_profiles;
create policy partner_read on public.partner_profiles for select
  using (user_id = private.current_app_user() or private.is_active_member(user_id));

-- A banned account could still rename itself.
drop policy if exists users_update on public.users;
create policy users_update on public.users for update
  using (id = private.current_app_user())
  with check (id = private.current_app_user());

create or replace function private.people_on_the_map()
 returns table(id uuid, name text, avatar_url text, role text, sport text, latitude double precision, longitude double precision, share_level text)
 language sql
 stable security definer
 set search_path to 'private', 'public', 'extensions'
as $function$
  with me as (select current_app_user() as id)
  select
    u.id,
    u.name,
    u.avatar_url,
    case when c.user_id is not null then 'coach' else 'member' end as role,
    coalesce(cs.name, ps.name) as sport,
    case when u.location_precision = 'exact'
         then st_y(u.location::geometry)
         else round(st_y(u.location::geometry)::numeric, 2)::double precision
    end as latitude,
    case when u.location_precision = 'exact'
         then st_x(u.location::geometry)
         else round(st_x(u.location::geometry)::numeric, 2)::double precision
    end as longitude,
    u.location_precision as share_level
  from users u
  cross join me
  left join coach_profiles c on c.user_id = u.id
  left join partner_profiles p on p.user_id = u.id
  left join sports cs on cs.id = c.sport_id
  left join sports ps on ps.id = p.sport_id
  where u.location is not null
    and private.is_active_member(u.id)
    and u.id <> me.id
    -- A block hides the map pin in both directions, the same way it hides
    -- messages. Seeing where someone is is not less than messaging them.
    and not exists (
      select 1 from user_blocks b
       where (b.blocker_id = me.id and b.blocked_id = u.id)
          or (b.blocker_id = u.id and b.blocked_id = me.id)
    );
$function$;

create or replace function private.start_conversation(p_other uuid)
 returns uuid
 language plpgsql
 security definer
 set search_path to 'private', 'public', 'extensions'
as $function$
declare
  v_me   uuid := require_app_user();
  v_conv uuid;
begin
  if p_other is null or p_other = v_me then
    raise exception 'pick someone else to message';
  end if;

  if not private.is_active_member(p_other) then
    raise exception 'that person is not available';
  end if;

  if is_blocked_with(p_other) then
    raise exception 'this conversation is not available';
  end if;

  select c.id into v_conv
    from conversations c
   where exists (select 1 from conversation_participants p
                  where p.conversation_id = c.id and p.user_id = v_me)
     and exists (select 1 from conversation_participants p
                  where p.conversation_id = c.id and p.user_id = p_other)
     and (select count(*) from conversation_participants p
           where p.conversation_id = c.id) = 2
   limit 1;

  if v_conv is not null then
    return v_conv;
  end if;

  insert into conversations default values returning id into v_conv;
  insert into conversation_participants (conversation_id, user_id)
  values (v_conv, v_me), (v_conv, p_other);

  return v_conv;
end $function$;

-- Why the app is refusing this account, for the one person it concerns.
-- Reads auth.uid() itself: current_app_user() is null for exactly the accounts
-- that need to ask.
create or replace function public.my_account_state()
 returns table(state text, suspended_until timestamptz)
 language sql
 stable security definer
 set search_path to 'public'
as $function$
  select case when u.deleted_at is not null then 'deleted'
              when u.account_state = 'suspended' and u.suspended_until <= now() then 'active'
              else u.account_state::text end,
         case when u.account_state = 'suspended' and u.suspended_until > now() then u.suspended_until end
    from users u
   where u.auth_id = auth.uid();
$function$;
revoke all on function public.my_account_state() from public, anon;
grant execute on function public.my_account_state() to authenticated;

-- Can these two arrange a session at all? On the tables rather than in each
-- booking function, so no route around it exists.
create or replace function private.check_pair(p_client uuid, p_coach uuid)
 returns void
 language plpgsql
 stable security definer
 set search_path to 'public'
as $function$
begin
  if not private.is_active_member(p_coach) or exists (
    select 1 from user_blocks b
     where (b.blocker_id = p_client and b.blocked_id = p_coach)
        or (b.blocker_id = p_coach and b.blocked_id = p_client)
  ) then
    raise exception 'This coach is not available.';
  end if;
end $function$;
revoke all on function private.check_pair(uuid, uuid) from public, anon, authenticated;

create or replace function private.guard_session_pair()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  perform private.check_pair(new.client_id, new.coach_id);
  return new;
end $function$;
revoke all on function private.guard_session_pair() from public, anon, authenticated;

drop trigger if exists trg_bookings_check_pair on public.bookings;
create trigger trg_bookings_check_pair before insert on public.bookings
  for each row execute function private.guard_session_pair();
drop trigger if exists trg_appointment_requests_check_pair on public.appointment_requests;
create trigger trg_appointment_requests_check_pair before insert on public.appointment_requests
  for each row execute function private.guard_session_pair();
