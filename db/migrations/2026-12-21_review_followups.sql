-- What the security review of the 2026-12-20 migrations asked for. Run after all
-- of them: each function below replaces one they created.
--
-- 1. A client saying "it did not happen" gave themselves the pack session or the
--    money back. It is now a claim the coach answers.
-- 2. A coach could move a session to minutes away and mark the client absent.
-- 3. A coach could end a pack at any refund, even nothing.
-- 4. "Suspend author" turned a ban into a suspension and could shorten one.
-- 5. A suspended admin could lift their own suspension.
-- 6. Deleting an account got round a ban, and skipped unanswered sessions.
--
-- `create or replace` keeps the grants the functions already have.

alter table public.bookings add column if not exists client_denied_at timestamptz;

-- The claim has to bind the coach too: marking the client absent also closes the
-- session, in the coach's favour, so it is not an answer to "it did not happen".
create or replace function private.guard_contested_no_show()
 returns trigger
 language plpgsql
 set search_path to 'public'
as $function$
begin
  raise exception 'Your client says this session did not happen, so it cannot be marked as missed. Agree with them, or use Report on their profile.';
end $function$;
drop trigger if exists trg_guard_contested_no_show on public.bookings;
create trigger trg_guard_contested_no_show before update of status on public.bookings
  for each row when (new.status = 'no_show' and old.status <> 'no_show' and old.client_denied_at is not null)
  execute function private.guard_contested_no_show();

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

  -- Calling it off gives something back: a pack session, or money BOOK'D holds.
  -- The client gains by saying so, so their word alone is a claim the coach
  -- answers. The coach, who gives it up, can call it off at once.
  if v_me = v_row.client_id and (v_row.balance_id is not null or v_row.payment_id is not null) then
    if v_row.client_denied_at is not null then
      raise exception 'You already said so. Your coach has to answer.';
    end if;
    update bookings b set client_denied_at = now() where b.id = p_booking;
    insert into notifications (user_id, type, title, body)
    select v_row.coach_id, 'booking'::notif_type,
           coalesce(u.name, 'Your client') || ' says a session did not happen',
           private.session_when(v_row.scheduled_for) || '. Answer in My day.'
      from users u where u.id = v_me;
    return;
  end if;

  v_prev := current_setting('app.payments_internal', true);
  perform set_config('app.payments_internal', 'on', true);
  update bookings b set status = 'cancelled', coach_confirmed_at = null, client_confirmed_at = null
   where b.id = p_booking;
  perform set_config('app.payments_internal', coalesce(v_prev, 'off'), true);
end $function$;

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
  -- The client did not agree to the new time, so they get time to see it and
  -- cancel. Without this a coach could move a session to minutes from now and
  -- mark them absent.
  if v_me = v_row.coach_id and p_at < now() + interval '3 hours' then
    raise exception 'Give your client at least 3 hours'' notice of a new time.';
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

create or replace function private.decide_package_cancellation(p_id uuid, p_status text, p_refund_cents integer default null::integer)
 returns table(id uuid, status text, refund_cents integer)
 language plpgsql
 security definer
 set search_path to 'private', 'public', 'extensions'
as $function$
declare
  v_me uuid := require_app_user();
  v_row package_cancellations%rowtype;
  v_asked int;
  v_full int;
begin
  if p_status not in ('approved', 'rejected') then
    raise exception 'A request is approved or rejected.';
  end if;

  select * into v_row from package_cancellations r where r.id = p_id for update;
  if v_row.id is null then
    raise exception 'That request no longer exists.';
  end if;
  if v_me <> v_row.coach_id then
    raise exception 'Only the coach can answer this request.';
  end if;
  if v_row.status not in ('requested', 'offered') then
    raise exception 'That request has already been answered.';
  end if;

  if p_status = 'approved' and p_refund_cents is null then
    raise exception 'Say how much you are giving back, even if it is nothing.';
  end if;
  if p_refund_cents is not null and p_refund_cents < 0 then
    raise exception 'A refund cannot be negative.';
  end if;
  if p_status = 'approved' then
    perform private.check_pack_refund(v_row.balance_id, p_refund_cents);
    -- Approving ends the pack, so on the coach's word alone it takes what the
    -- client last asked for, or everything. Less is an offer they answer.
    select o.amount_cents into v_asked from package_refund_offers o
     where o.request_id = p_id and o.offered_by = v_row.client_id
     order by o.seq desc limit 1;
    select coalesce(private.pack_held_cents(c.id), c.price_cents) into v_full
      from client_package_balances c where c.id = v_row.balance_id;
    if least(v_asked, v_full) is null or p_refund_cents < least(v_asked, v_full) then
      raise exception 'That is less than they asked for. Send it as an offer, so they can accept or counter.';
    end if;
  end if;

  return query
    update package_cancellations r
       set status = p_status,
           refund_cents = case when p_status = 'approved' then p_refund_cents else null end,
           decided_by = v_me,
           decided_at = now()
     where r.id = p_id
    returning r.id, r.status, r.refund_cents;
end $function$;

create or replace function public.admin_decide_flag(p_flag uuid, p_actor uuid, p_verdict flag_verdict, p_days integer default null)
returns void language plpgsql security definer set search_path to 'public', 'private', 'extensions' as $f$
declare v_subject uuid; v_type text;
begin
    if not exists (select 1 from users
                   where id = p_actor and is_admin and deleted_at is null
                     and (account_state = 'active'
                          or (account_state = 'suspended' and suspended_until <= now()))) then
        raise exception 'only an active admin can decide a flag';
    end if;
    if p_verdict = 'suspended' and (p_days is null or p_days < 1 or p_days > 3650) then
        raise exception 'a suspension needs a length between 1 and 3650 days';
    end if;

    update safety_flags set verdict = p_verdict, decided_by = p_actor
    where id = p_flag and verdict is null
    returning subject_id, subject_type into v_subject, v_type;
    if v_subject is null then
        raise exception 'that flag has already been decided';
    end if;

    if not exists (select 1 from users where id = v_subject) then
        return;
    end if;
    if p_verdict = 'reinstated' then
        update users set account_state = 'active', suspended_until = null
        where id = v_subject and account_state = 'suspended';

        return;
    end if;
    if v_subject = p_actor then
        raise exception 'an admin cannot sanction their own account';
    end if;
    if exists (select 1 from users where id = v_subject and is_admin and deleted_at is null)
       and (select count(*) from users
            where is_admin and deleted_at is null and account_state <> 'banned') <= 1 then
        raise exception 'the last active admin cannot be sanctioned';
    end if;

    -- Never softens what is already there: a ban stays a ban, a suspension with
    -- no end keeps none, and a longer one is not cut short.
    update users set account_state = 'suspended',
           suspended_until = case
             when account_state = 'suspended' and suspended_until is null then null
             else greatest(suspended_until, now() + make_interval(days => p_days)) end
    where id = v_subject and account_state <> 'banned';
end;
$f$;

create or replace function public.delete_account_data(p_auth uuid)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public', 'private'
as $function$
declare
  v_user  uuid;
  v_name  text;
  v_count int;
  v_next  uuid;
  v_ids   uuid[];
  v_files jsonb;
  r       record;
begin
  if p_auth is null then raise exception 'An auth id is required.'; end if;

  select coalesce(jsonb_agg(jsonb_build_object('bucket', o.bucket_id, 'path', o.name)), '[]'::jsonb)
    into v_files
    from storage.objects o
   where (o.bucket_id in ('avatars', 'certificates') and (storage.foldername(o.name))[1] = p_auth::text)
      or (o.bucket_id = 'chat-media' and o.owner = p_auth);

  select id, name into v_user, v_name from users where auth_id = p_auth for update;
  if v_user is null then return jsonb_build_object('files', v_files); end if;

  -- Deleting frees the email for a new sign-up, so it must not be the way out
  -- of a ban or a suspension. Erasing such an account is done by an admin.
  if exists (select 1 from users where id = v_user
              and (account_state = 'banned'
                or (account_state = 'suspended' and (suspended_until is null or suspended_until > now())))) then
    raise exception 'This account is suspended or banned, so it cannot be deleted from the app.';
  end if;

  -- What has to be settled first. The wording is shown as it is.
  select count(*) into v_count from bookings
   where coach_id = v_user and status in ('pending', 'confirmed') and scheduled_for >= now();
  if v_count > 0 then
    raise exception 'You still have % with clients. Finish or cancel them, then delete your account.',
      case when v_count = 1 then '1 session booked' else v_count || ' sessions booked' end;
  end if;

  select count(*) into v_count from bookings
   where coach_id = v_user and status = 'confirmed' and scheduled_for < now() and coach_confirmed_at is null;
  if v_count > 0 then
    raise exception 'You have % you have not answered for. Say whether they happened, then delete your account.',
      case when v_count = 1 then '1 past session' else v_count || ' past sessions' end;
  end if;

  if exists (select 1 from package_cancellations
              where coach_id = v_user and status in ('requested', 'offered')) then
    raise exception 'A client is waiting for an answer about cancelling a package. Settle it, then delete your account.';
  end if;

  if exists (select 1 from payments
              where (payer_id = v_user or payee_id = v_user) and status in ('charging', 'held'))
     or exists (select 1 from refunds where member_id = v_user and status <> 'sent')
     or exists (select 1 from payee_payouts where payee_id = v_user and status <> 'sent')
  then
    raise exception 'A payment, refund or payout of yours is not finished yet. Once it is, you can delete your account.';
  end if;

  -- Packs with sessions left do not stop a deletion: they never expire, so one
  -- silent client could stop it for good. Money BOOK'D holds already did, above.
  -- What was paid directly is between the two of them, so the client is told.
  insert into notifications (user_id, type, title, body)
  select g.client_id, 'booking'::notif_type, v_name || ' deleted their account',
         'Your pack still had ' || g.remaining || case when g.remaining = 1 then ' session' else ' sessions' end
         || '. You paid them directly, so ask them about it.'
    from package_progress g
   where g.coach_id = v_user and g.state = 'live' and g.remaining > 0;

  -- Their own plans. trg_notify_on_booking tells the coach (see
  -- 2026-12-20_d_session_changes.sql).
  update bookings set status = 'cancelled'
   where client_id = v_user and status in ('pending', 'confirmed') and scheduled_for >= now();

  for r in
    update partner_sessions set status = 'cancelled'
     where v_user in (proposer_id, partner_id) and status in ('proposed', 'accepted') and scheduled_for >= now()
    returning proposer_id, partner_id, slot_label
  loop
    -- trg_notify_partner_session tells the proposer. It cannot know that the
    -- proposer is the one leaving, so the partner is told here.
    if r.proposer_id = v_user then
      insert into notifications (user_id, type, title, body)
      values (r.partner_id, 'partner_session', v_name || ' cancelled a session', r.slot_label);
    end if;
  end loop;

  update court_reservations set status = 'cancelled'
   where client_id = v_user and status in ('pending', 'confirmed') and starts_at > now();
  update venue_event_entries e set status = 'cancelled'
    from venue_events v
   where v.id = e.venue_event_id and e.client_id = v_user
     and e.status in ('pending', 'confirmed') and v.starts_on >= current_date;
  update package_cancellations set status = 'withdrawn'
   where client_id = v_user and status in ('requested', 'offered');

  -- A community must not lose its only owner. The longest-serving admin takes
  -- over, then moderator, then member (the order of the role type). With nobody
  -- else in it the community stays, without an owner.
  for r in
    select c.id, c.name
      from community_members m join communities c on c.id = m.community_id
     where m.user_id = v_user and m.role = 'owner'
       and not exists (
         select 1 from community_members o join users u on u.id = o.user_id
          where o.community_id = m.community_id and o.role = 'owner'
            and o.user_id <> v_user and u.deleted_at is null)
  loop
    select m.user_id into v_next
      from community_members m join users u on u.id = m.user_id
     where m.community_id = r.id and m.user_id <> v_user
       and u.deleted_at is null and u.account_state = 'active'
     order by m.role, m.joined_at, m.user_id
     limit 1;
    if v_next is not null then
      update community_members set role = 'owner', assigned_by = null
       where community_id = r.id and user_id = v_next;
      insert into notifications (user_id, type, title, body)
      values (v_next, 'system', 'You now own ' || r.name,
              'Its owner deleted their account, so it is yours to run now.');
    end if;
  end loop;

  with gone as (delete from community_members where user_id = v_user returning community_id)
  select array_agg(community_id) into v_ids from gone;
  update communities c set members_count =
      (select count(*) from community_members m where m.community_id = c.id)
   where c.id = any (v_ids);

  with gone as (delete from subgroup_members where user_id = v_user returning subgroup_id)
  select array_agg(subgroup_id) into v_ids from gone;
  update subgroups s set members_count =
      (select count(*) from subgroup_members m where m.subgroup_id = s.id)
   where s.id = any (v_ids);

  -- Events still to come. The ones they went to keep their count.
  with gone as (
    delete from event_attendees a using events e
     where e.id = a.event_id and a.user_id = v_user and e.starts_at > now()
    returning a.event_id)
  select array_agg(event_id) into v_ids from gone;
  update events e set attendees_count =
      (select count(*) from event_attendees a
        where a.event_id = e.id and attendance_is_confirmed(a.payment))
   where e.id = any (v_ids);

  delete from community_join_requests where user_id = v_user;
  delete from community_suggestions where v_user in (from_user, to_user);
  delete from event_invitations where user_id = v_user;

  -- Coaching: off Discover, nothing left to book.
  update packages set active = false where coach_id = v_user and active;
  update appointment_requests set status = 'declined' where coach_id = v_user and status = 'pending';
  delete from coach_availability where coach_id = v_user;
  delete from coach_blackouts where coach_id = v_user;
  delete from coach_promos where coach_id = v_user;
  delete from certifications where coach_id = v_user;
  delete from coach_profiles where user_id = v_user;  -- takes coach_sports with it

  -- Personal to this account alone.
  delete from appointment_requests where client_id = v_user;
  delete from partner_profiles where user_id = v_user;
  delete from profile_tags where user_id = v_user;
  delete from user_goals where user_id = v_user;
  delete from calendar_integrations where user_id = v_user;
  delete from push_tokens where user_id = v_user;
  delete from notification_prefs where user_id = v_user;
  delete from notifications where user_id = v_user;
  delete from loyalty_ledger where user_id = v_user;
  delete from loyalty_accounts where user_id = v_user;
  delete from conversation_participants where user_id = v_user;
  delete from follows where v_user in (follower_id, subject_id);
  delete from user_blocks where v_user in (blocker_id, blocked_id);
  delete from shop_members where user_id = v_user;
  update shop_registration_requests set phone = null, email = null where submitted_by = v_user;

  -- Payments point at the method they used, so the row stays and what it held
  -- goes: `token` is the whole Whish number.
  update payment_methods
     set token = '', display = '', default_pay = false, default_receive = false,
         removed_at = coalesce(removed_at, now())
   where user_id = v_user;

  -- `initials` is generated from the name. The auth link is cut here because
  -- removing the auth user would otherwise cascade into this row.
  update users set
    name = 'Deleted account', email = null, phone = null, avatar_url = null, city = null,
    location = null, location_precision = 'area',
    instagram = null, facebook = null, tiktok = null, website = null,
    is_admin = false, is_dev_admin = false, platform_role = 'user',
    deleted_at = now(), auth_id = null
  where id = v_user;

  return jsonb_build_object('files', v_files);
end $function$;
