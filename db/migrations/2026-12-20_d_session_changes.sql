-- What can happen to a session after it is booked, and who is told.
--
-- Cancelling told nobody, a coach could complete or revive a session alone, a
-- session that never took place could not be given back, and the only way to
-- move one was to cancel it and hope the new time was free.
--
-- Needs 2026-12-20_a_accounts_and_blocks.sql, _b_session_times.sql and
-- _c_pack_purchases.sql.

create or replace function public.guard_booking_status_transition()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'private', 'extensions'
as $function$
declare v_actor uuid;
begin
  if current_setting('app.payments_internal', true) = 'on' then return new; end if;
  if current_setting('role', true) = 'service_role' then return new; end if;
  if new.status = old.status then return new; end if;

  v_actor := current_app_user();
  if v_actor = new.client_id then
    if new.status <> 'cancelled' or old.status not in ('pending','confirmed') then
      raise exception 'clients may only cancel pending or confirmed bookings';
    end if;
    if old.scheduled_for <= now() then
      raise exception 'This session has already started.';
    end if;
  elsif v_actor = new.coach_id then
    if old.status not in ('pending','confirmed') then
      raise exception 'That session is already closed.';
    end if;
    if new.status not in ('confirmed','completed','no_show','cancelled') then
      raise exception 'unsupported coach booking status transition';
    end if;
    if new.status in ('completed','no_show') and old.scheduled_for > now() then
      raise exception 'That session has not started yet.';
    end if;
    -- confirm_session_fulfilled writes this one, once both have answered.
    if new.status = 'completed' then
      raise exception 'A session is done when you have both said it happened.';
    end if;
    if new.status = 'cancelled' and old.scheduled_for <= now() then
      raise exception 'This session has already started.';
    end if;
    if new.status = 'no_show' and (old.client_confirmed_at is not null or old.coach_confirmed_at is not null) then
      raise exception 'One of you already said this session happened.';
    end if;
    if new.status in ('confirmed','no_show') and old.status = 'pending' and exists (
         select 1 from payments where id = old.payment_id and status in ('awaiting_payment','charging')) then
      raise exception 'This booking has not been paid for yet.';
    end if;
  else
    raise exception 'not authorized to update booking status';
  end if;
  return new;
end $function$;

-- Either of you can say a past session did not take place. It is called off,
-- goes back to the pack if it came from one, and the other side is told.
create or replace function public.session_did_not_happen(p_booking uuid)
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare v_me uuid := require_app_user(); v_row bookings%rowtype; v_prev text;
begin
  select * into v_row from bookings b where b.id = p_booking for update;
  if v_row.id is null then
    raise exception 'That session no longer exists.';
  end if;
  if v_me <> v_row.client_id and v_me <> v_row.coach_id then
    raise exception 'That session is not yours.';
  end if;
  if v_row.status <> 'confirmed' then
    raise exception 'That session is already closed.';
  end if;
  if v_row.scheduled_for > now() then
    raise exception 'That session has not started yet. Cancel it instead.';
  end if;
  if (case when v_me = v_row.coach_id then v_row.client_confirmed_at else v_row.coach_confirmed_at end) is not null then
    raise exception 'They already said this session happened. Use Report on their profile if you disagree.';
  end if;

  v_prev := current_setting('app.payments_internal', true);
  perform set_config('app.payments_internal', 'on', true);
  update bookings b set status = 'cancelled', coach_confirmed_at = null, client_confirmed_at = null
   where b.id = p_booking;
  perform set_config('app.payments_internal', coalesce(v_prev, 'off'), true);
end $function$;
revoke all on function public.session_did_not_happen(uuid) from public, anon;
grant execute on function public.session_did_not_happen(uuid) to authenticated;

-- Move an upcoming session. The new time passes the same checks as a new
-- booking; the price, the pack and the payment stay as they are.
create or replace function public.reschedule_session(p_booking uuid, p_at timestamptz, p_label text)
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare v_me uuid := require_app_user(); v_row bookings%rowtype; v_name text;
begin
  select * into v_row from bookings b where b.id = p_booking for update;
  if v_row.id is null then
    raise exception 'That session no longer exists.';
  end if;
  if v_me <> v_row.client_id and v_me <> v_row.coach_id then
    raise exception 'That session is not yours.';
  end if;
  if v_row.status = 'pending' then
    raise exception 'This session has not been paid for yet.';
  end if;
  if v_row.status <> 'confirmed' then
    raise exception 'That session is already closed.';
  end if;
  if v_row.scheduled_for <= now() then
    raise exception 'This session has already started.';
  end if;
  if p_at = v_row.scheduled_for then
    raise exception 'That is the time it already has.';
  end if;
  perform private.check_pair(v_row.client_id, v_row.coach_id);
  perform private.check_session_time(v_row.client_id, v_row.coach_id, p_at, p_label, p_booking);

  update bookings b
     set scheduled_for = p_at,
         slot_label = to_char(p_at at time zone 'Asia/Beirut', 'FMHH12:MI AM')
   where b.id = p_booking;

  select name into v_name from users where id = v_me;
  insert into notifications (user_id, type, title, body)
  values (case when v_me = v_row.client_id then v_row.coach_id else v_row.client_id end,
          'booking'::notif_type,
          coalesce(v_name, 'They') || ' moved your session',
          'From ' || private.session_when(v_row.scheduled_for) || ' to ' || private.session_when(p_at) || '.');
end $function$;
revoke all on function public.reschedule_session(uuid, timestamptz, text) from public, anon;
grant execute on function public.reschedule_session(uuid, timestamptz, text) to authenticated;

-- Every notice about a session being booked, called off or missed. A booking
-- that waits for payment is announced when it is paid, not before.
create or replace function public.notify_on_booking()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'private', 'extensions'
as $function$
declare
  v_client text;
  v_coach  text;
  v_when   text := private.session_when(new.scheduled_for);
  v_actor  uuid;
  v_to     uuid;
begin
  if tg_op = 'UPDATE' and new.status = old.status then return null; end if;
  if current_setting('app.quiet_sessions', true) = 'on' then return null; end if;

  select coalesce(name, 'A member') into v_client from users where id = new.client_id;
  select coalesce(name, 'Your coach') into v_coach from users where id = new.coach_id;

  if new.status = 'confirmed' and (tg_op = 'INSERT' or old.status = 'pending') then
    insert into notifications (user_id, type, title, body)
    values (new.client_id, 'booking'::notif_type, 'Session booked with ' || v_coach, v_when),
           (new.coach_id, 'booking'::notif_type, 'New booking from ' || v_client, v_when);
    return null;
  end if;
  if tg_op = 'INSERT' then return null; end if;

  if new.status = 'no_show' then
    insert into notifications (user_id, type, title, body)
    values (new.client_id, 'booking'::notif_type, v_coach || ' said you did not come',
            v_when || '. Message them if that is wrong.');
    return null;
  end if;
  if new.status <> 'cancelled' then return null; end if;

  v_actor := private.current_app_user();
  if v_actor is distinct from new.client_id and v_actor is distinct from new.coach_id then v_actor := null; end if;

  -- An unpaid booking was never announced to the coach, so its end is not
  -- either. One notice per checkout, however many sessions it was for.
  if old.status = 'pending' and old.payment_id is not null and v_actor is distinct from new.coach_id then
    if v_actor is null and exists (select 1 from payments where id = old.payment_id and subject_id = new.id) then
      insert into notifications (user_id, type, title, body)
      values (new.client_id, 'booking'::notif_type, 'Your booking with ' || v_coach || ' was not paid in time',
              'The time is free again. Book it again if you still want it.');
    end if;
    return null;
  end if;

  foreach v_to in array array[new.client_id, new.coach_id] loop
    continue when v_to = v_actor;
    insert into notifications (user_id, type, title, body)
    values (v_to, 'booking'::notif_type,
            case when v_actor is null then 'Your session was cancelled'
                 else (case when v_to = new.client_id then v_coach else v_client end)
                   || case when old.scheduled_for <= now() then ' said your session did not happen'
                           else ' cancelled your session' end end,
            v_when || case when new.balance_id is null then ''
                           when v_to = new.client_id then '. It is back on your pack.'
                           else '. It is back on their pack.' end);
  end loop;
  return null;
end $function$;

drop trigger if exists trg_notify_on_booking on public.bookings;
create trigger trg_notify_on_booking after insert or update of status on public.bookings
  for each row execute function public.notify_on_booking();

create or replace function public.notify_session_confirmation()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare v_to uuid; v_from text; v_both boolean;
begin
  if new.coach_confirmed_at is not distinct from old.coach_confirmed_at
     and new.client_confirmed_at is not distinct from old.client_confirmed_at then
    return new;
  end if;
  -- Calling a session off takes the answers back; that has its own notice.
  if new.status = 'cancelled' then return new; end if;

  v_both := new.coach_confirmed_at is not null and new.client_confirmed_at is not null;

  if new.coach_confirmed_at is distinct from old.coach_confirmed_at then
    v_to := new.client_id;
    select name into v_from from users where id = new.coach_id;
  else
    v_to := new.coach_id;
    select name into v_from from users where id = new.client_id;
  end if;

  insert into notifications (user_id, type, title, body)
  values (
    v_to,
    'booking'::notif_type,
    case when v_both
      then 'Session confirmed by both of you'
      else coalesce(v_from, 'They') || ' confirmed your session happened' end,
    case when v_both
      then 'Nothing else to do -- it is settled.'
      else 'Confirm it too, and the session is settled.' end
  );
  return new;
end $function$;

-- ---------------------------------------------------------------- partner sessions

create or replace function public.guard_partner_session_blocks()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'private', 'extensions'
as $function$
begin
  if not private.is_active_member(new.partner_id) or exists (
    select 1 from user_blocks b
     where (b.blocker_id = new.proposer_id and b.blocked_id = new.partner_id)
        or (b.blocker_id = new.partner_id and b.blocked_id = new.proposer_id)
  ) then
    raise exception 'You cannot arrange a session with this member.';
  end if;
  if new.scheduled_for <= now() then
    raise exception 'Pick a time that has not already passed.';
  end if;
  if exists (
    select 1 from partner_sessions s
     where s.scheduled_for = new.scheduled_for and s.status in ('proposed', 'accepted')
       and ((s.proposer_id = new.proposer_id and s.partner_id = new.partner_id)
         or (s.proposer_id = new.partner_id and s.partner_id = new.proposer_id))
  ) then
    raise exception 'The two of you already have an invitation for that time.';
  end if;
  return new;
end $function$;

create or replace function private.decide_partner_session(p_id uuid, p_status text)
 returns table(id uuid, status text)
 language plpgsql
 security definer
 set search_path to 'private', 'public', 'extensions'
as $function$
declare
  v_me uuid := require_app_user();
  v_row partner_sessions%rowtype;
begin
  if p_status not in ('accepted','declined','cancelled') then
    raise exception 'A session is accepted, declined or cancelled.';
  end if;

  select * into v_row from partner_sessions s where s.id = p_id;
  if v_row.id is null then
    raise exception 'That session no longer exists.';
  end if;
  if v_me <> v_row.proposer_id and v_me <> v_row.partner_id then
    raise exception 'That session is not yours.';
  end if;

  -- Accepting or declining is the invited person's call. The proposer
  -- accepting their own invitation would make the other person's agreement
  -- meaningless.
  if p_status in ('accepted','declined') and v_me <> v_row.partner_id then
    raise exception 'Only the person invited can accept or decline.';
  end if;

  -- A decided session does not silently flip: declining something already
  -- accepted has to go through cancel, which both sides can see happened.
  if p_status in ('accepted','declined') and v_row.status <> 'proposed' then
    raise exception 'That session has already been answered.';
  end if;
  if p_status = 'accepted' and v_row.scheduled_for <= now() then
    raise exception 'That time has already passed. Suggest a new one.';
  end if;
  if p_status = 'cancelled' and v_row.status = 'cancelled' then
    return;
  end if;

  return query
    update partner_sessions s
       set status = p_status
     where s.id = p_id
    returning s.id, s.status;
end $function$;

-- An invitation nobody answered leaves the calendar when its time has passed.
create or replace function private.my_calendar(p_days integer default 60)
 returns table(id uuid, kind text, title text, detail text, starts_at timestamptz, status text, with_name text, needs_answer boolean)
 language sql
 stable security definer
 set search_path to 'private', 'public', 'extensions'
as $function$
  with me as (select current_app_user() as id)
  select b.id,
         'booking'::text,
         case when b.coach_id = me.id then 'Session with ' || coalesce(cl.name, 'a member')
              else 'Session with ' || coalesce(co.name, 'your coach') end,
         b.slot_label,
         b.scheduled_for,
         b.status::text,
         case when b.coach_id = me.id then cl.name else co.name end,
         false
    from bookings b
    cross join me
    left join users co on co.id = b.coach_id
    left join users cl on cl.id = b.client_id
   where (b.client_id = me.id or b.coach_id = me.id)
     and b.scheduled_for between now() - interval '1 day' and now() + (p_days || ' days')::interval
     and b.status <> 'cancelled'

  union all

  -- Free peer training. A proposal you have not answered is flagged, because it
  -- is the only calendar entry waiting on you.
  select s.id,
         'partner'::text,
         'Training with ' || coalesce(case when s.proposer_id = me.id then pa.name else pr.name end, 'a partner'),
         s.slot_label,
         s.scheduled_for,
         s.status,
         case when s.proposer_id = me.id then pa.name else pr.name end,
         (s.status = 'proposed' and s.partner_id = me.id)
    from partner_sessions s
    cross join me
    left join users pr on pr.id = s.proposer_id
    left join users pa on pa.id = s.partner_id
   where (s.proposer_id = me.id or s.partner_id = me.id)
     and s.scheduled_for between now() - interval '1 day' and now() + (p_days || ' days')::interval
     and s.status not in ('declined','cancelled')
     and (s.status <> 'proposed' or s.scheduled_for > now())

  union all

  -- Community events you said you would attend.
  select e.id,
         'event'::text,
         e.title,
         e.location,
         e.starts_at,
         'going'::text,
         null::text,
         false
    from events e
    cross join me
    join event_attendees a on a.event_id = e.id and a.user_id = me.id
   where e.starts_at between now() - interval '1 day' and now() + (p_days || ' days')::interval

  order by 5;
$function$;
