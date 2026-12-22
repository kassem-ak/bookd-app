-- One rule for when a session may be.
--
-- Everything here is Beirut time, because the coach's hours are. The weekday,
-- the date a day off is matched on and the time label all come from the instant
-- itself; before this the server took the caller's label on trust and a phone
-- abroad stored the wrong hour under the right label.

-- How long a session takes. The app's copy is SESSION_MINUTES in
-- expo-app/src/lib/calendarGrid.ts.
create or replace function private.session_length()
 returns interval
 language sql
 immutable
 set search_path to ''
as $function$ select interval '60 minutes' $function$;
revoke all on function private.session_length() from public, anon, authenticated;

-- "Monday 4 May at 5:30 PM", for a message somebody reads.
create or replace function private.session_when(p_at timestamptz)
 returns text
 language sql
 stable
 set search_path to ''
as $function$
  select to_char(p_at at time zone 'Asia/Beirut', 'FMDay FMDD FMMonth "at" FMHH12:MI AM')
$function$;
revoke all on function private.session_when(timestamptz) from public, anon, authenticated;

-- Raises a sentence if this client cannot have this coach at this moment.
-- `p_label` is the time the app showed ("5:30 PM"); `p_moving` is the booking
-- being rescheduled, which cannot clash with itself.
create or replace function private.check_session_time(
  p_client uuid, p_coach uuid, p_at timestamptz, p_label text, p_moving uuid default null)
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_local timestamp := p_at at time zone 'Asia/Beirut';
  v_slot  text := to_char(v_local, 'FMHH12:MI AM');
  v_day   text := to_char(v_local, 'FMDay FMDD FMMonth');
  v_who   uuid;
begin
  if p_client = p_coach then
    raise exception 'You cannot book a session with yourself.';
  end if;
  if p_at is null then
    raise exception 'One of those sessions has no time.';
  end if;
  if p_at <= now() then
    raise exception 'That time has already passed. Pick another one.';
  end if;
  if not exists (select 1 from coach_profiles where user_id = p_coach) then
    raise exception 'This person is not coaching right now.';
  end if;
  if p_label is not null and upper(btrim(p_label)) <> v_slot then
    raise exception 'That time is % in Beirut, not %. Reload the app and pick it again.', v_slot, p_label;
  end if;

  if exists (select 1 from coach_blackouts b
              where b.coach_id = p_coach and b.on_date = v_local::date) then
    raise exception 'That coach is not available on %.', v_day;
  end if;
  if not exists (select 1 from coach_availability a where a.coach_id = p_coach) then
    raise exception 'This coach has not set their hours yet. Message them to arrange a session.';
  end if;
  -- Hours are stored as half-hour starts and a session takes an hour, so the
  -- half-hour after the start must be offered too: no 9:30 when the coach
  -- stops at 10.
  if not exists (select 1 from coach_availability a
                  where a.coach_id = p_coach and a.slot = v_slot
                    and a.weekday = extract(isodow from v_local)::int - 1)
     or not exists (select 1 from coach_availability a
                  where a.coach_id = p_coach
                    and a.slot = to_char(v_local + interval '30 minutes', 'FMHH12:MI AM')
                    and a.weekday = extract(isodow from v_local + interval '30 minutes')::int - 1) then
    raise exception 'That coach is not available at % on %.', v_slot, v_day;
  end if;

  -- One booking at a time per person, always in the same order, so two people
  -- taking the same hour cannot both pass the checks below.
  for v_who in select x from unnest(array[p_client, p_coach]) x order by x loop
    perform pg_advisory_xact_lock(hashtextextended('session:' || v_who::text, 0));
  end loop;

  if exists (select 1 from bookings b
              where b.client_id = p_client and b.id is distinct from p_moving
                and b.status in ('pending', 'confirmed')
                and b.scheduled_for > p_at - private.session_length()
                and b.scheduled_for < p_at + private.session_length()) then
    raise exception 'You already have a session around % on %. Sessions take an hour.', v_slot, v_day;
  end if;
  if exists (select 1 from bookings b
              where b.coach_id = p_coach and b.id is distinct from p_moving
                and b.status in ('pending', 'confirmed')
                and b.scheduled_for > p_at - private.session_length()
                and b.scheduled_for < p_at + private.session_length()) then
    raise exception '% on % is already taken. Pick another time.', v_slot, v_day;
  end if;
end $function$;
revoke all on function private.check_session_time(uuid, uuid, timestamptz, text, uuid) from public, anon, authenticated;

-- When a coach is already busy, so the picker can leave those times out.
-- Instants only: who booked them is nobody else's business.
create or replace function public.coach_busy_times(p_coach uuid)
 returns setof timestamptz
 language plpgsql
 stable security definer
 set search_path to 'public'
as $function$
begin
  perform require_app_user();
  return query
    select b.scheduled_for from bookings b
     where b.coach_id = p_coach
       and b.status in ('pending', 'confirmed')
       and b.scheduled_for > now() - private.session_length()
     order by 1;
end $function$;
revoke all on function public.coach_busy_times(uuid) from public, anon;
grant execute on function public.coach_busy_times(uuid) to authenticated;
