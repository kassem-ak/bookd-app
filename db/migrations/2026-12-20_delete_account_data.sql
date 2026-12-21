-- Everything the database does when an account is deleted, in one transaction.
--
-- The delete-account Edge Function used to do this table by table over HTTP. It
-- missed most of them: a deleted coach stayed listed with a bio, a price and a
-- Book button, social links stayed readable, and a community whose only owner
-- left had nobody who could run it. A failure half way also left the account
-- half deleted.
--
-- Rows the other side also relies on -- bookings, payments, messages, reports
-- -- are kept, against a row that says "Deleted account".
--
-- Only the Edge Function calls this, with the service role, and it takes the
-- auth id from the caller's own verified token. Returns the stored files to
-- remove, which SQL cannot do: deleting the storage row leaves the file. They
-- are found by auth id rather than through `users`, so a second attempt after a
-- failure still finds them.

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

  -- What has to be settled first. The wording is shown as it is.
  select count(*) into v_count from bookings
   where coach_id = v_user and status in ('pending', 'confirmed') and scheduled_for >= now();
  if v_count > 0 then
    raise exception 'You still have % with clients. Finish or cancel them, then delete your account.',
      case when v_count = 1 then '1 session booked' else v_count || ' sessions booked' end;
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

revoke all on function public.delete_account_data(uuid) from public, anon, authenticated;
grant execute on function public.delete_account_data(uuid) to service_role;
