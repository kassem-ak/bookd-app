-- Memberships, chat and notifications. Run after 2026-12-20_events_dates_places
-- (it uses private.notify and private.notify_managers from there).

-- 1. Leaving and being removed ------------------------------------------------

-- Somebody who leaves comes off the events they can no longer see. Paid places
-- stay: those go through a refund, not a delete.
create or replace function private.leave_hidden_events(p_user uuid, p_comm uuid)
returns void language sql security definer set search_path to 'public', 'private' as $f$
  with gone as (
    delete from event_attendees a using events e
     where a.event_id = e.id and a.user_id = p_user and e.community_id = p_comm
       and a.payment <> 'paid' and coalesce(e.starts_at, now()) >= now()
       and not private.user_can_see_event(p_user, e)
    returning a.event_id, a.payment)
  update events e set attendees_count = greatest(0, e.attendees_count - 1)
    from gone g where e.id = g.event_id and g.payment = 'not_required' $f$;

-- An owner could press Leave, be told they had gone, and still own it. Now the
-- last owner is told what to do first. Someone who has left gets null back,
-- not 'member'.
create or replace function public.set_community_membership(p_community text, p_join boolean)
returns community_role language plpgsql security definer set search_path to 'public' as $f$
declare v_user uuid := require_app_user(); v_comm uuid := resolve_community(p_community); v_role community_role; v_rows int;
begin
  if p_join then
    perform request_community_membership(p_community, null);
  else
    select role into v_role from community_members where community_id = v_comm and user_id = v_user for update;
    if v_role = 'owner' and not exists (
         select 1 from community_members
          where community_id = v_comm and role = 'owner' and user_id <> v_user) then
      raise exception 'You own this community. Make someone else an owner, or delete it, before you leave.'
        using errcode = 'check_violation';
    end if;
    delete from community_members where community_id = v_comm and user_id = v_user;
    get diagnostics v_rows = row_count;
    if v_rows > 0 then
      update communities set members_count = greatest(0, members_count - 1) where id = v_comm;
      perform private.leave_hidden_events(v_user, v_comm);
    end if;
  end if;
  select role into v_role from community_members where community_id = v_comm and user_id = v_user;
  return v_role;
end $f$;

create or replace function public.remove_community_member(p_community uuid, p_user uuid)
returns integer language plpgsql security definer set search_path to 'public' as $f$
declare
  v_actor uuid := require_app_user();
  v_target community_role;
  v_actor_role community_role;
  v_rows int;
begin
  if not private.can_manage_community(v_actor, p_community) then
    raise exception 'Only an admin or moderator can remove someone.'
      using errcode = 'insufficient_privilege';
  end if;

  select role into v_target from community_members
  where community_id = p_community and user_id = p_user;
  select role into v_actor_role from community_members
  where community_id = p_community and user_id = v_actor;

  if v_target is null then return 0; end if;
  if v_target = 'owner' then
    raise exception 'The owner cannot be removed from their own community.'
      using errcode = 'check_violation';
  end if;
  if v_target in ('admin', 'moderator') and v_actor_role not in ('owner', 'admin') then
    raise exception 'Only an admin can remove another moderator or admin.'
      using errcode = 'insufficient_privilege';
  end if;

  delete from community_members where community_id = p_community and user_id = p_user;
  get diagnostics v_rows = row_count;
  if v_rows > 0 then
    update communities set members_count = greatest(0, members_count - 1) where id = p_community;
    update community_join_requests set status = 'rejected', decided_by = v_actor, decided_at = now()
     where community_id = p_community and user_id = p_user and status = 'pending';
    perform private.leave_hidden_events(p_user, p_community);
  end if;
  return v_rows;
end $f$;

-- 2. Join requests reach somebody ---------------------------------------------

create or replace function public.request_community_membership(p_community text, p_note text default null)
returns table (role community_role, request_status text)
language plpgsql security definer set search_path to 'public' as $f$
declare
  v_user uuid := require_app_user();
  v_comm uuid := resolve_community(p_community);
  v_privacy community_privacy;
  v_role community_role;
  v_rows int;
begin
  select c.privacy into v_privacy from communities c where c.id = v_comm;

  select m.role into v_role from community_members m
  where m.community_id = v_comm and m.user_id = v_user;
  if v_role is not null then
    return query select v_role, 'joined'::text;
    return;
  end if;

  if v_privacy = 'open' then
    insert into community_members (community_id, user_id, role)
    values (v_comm, v_user, 'member') on conflict do nothing;
    get diagnostics v_rows = row_count;
    if v_rows > 0 then
      update communities set members_count = members_count + 1 where id = v_comm;
    end if;
    return query select 'member'::community_role, 'joined'::text;
    return;
  end if;

  insert into community_join_requests (community_id, user_id, note)
  values (v_comm, v_user, nullif(btrim(coalesce(p_note, '')), ''))
  on conflict (community_id, user_id) where status = 'pending' do nothing;
  get diagnostics v_rows = row_count;
  if v_rows > 0 then
    perform private.notify_managers(v_comm, v_user,
      coalesce((select name from users where id = v_user), 'Someone') || ' asked to join '
        || (select name from communities where id = v_comm),
      nullif(btrim(coalesce(p_note, '')), ''), 'community_requests');
  end if;

  return query select 'member'::community_role, 'pending'::text;
end $f$;

create or replace function public.decide_join_request(p_request uuid, p_approve boolean)
returns request_status language plpgsql security definer set search_path to 'public' as $f$
declare
  v_actor uuid := require_app_user();
  v_req community_join_requests;
  v_rows int;
begin
  -- Locked: two admins answering at once would otherwise both pass the check.
  select * into v_req from community_join_requests where id = p_request for update;
  if v_req.id is null then
    raise exception 'That request no longer exists.' using errcode = 'no_data_found';
  end if;
  if not private.can_manage_community(v_actor, v_req.community_id) then
    raise exception 'Only an admin or moderator can answer that.'
      using errcode = 'insufficient_privilege';
  end if;
  if v_req.status <> 'pending' then
    raise exception 'That request has already been answered.'
      using errcode = 'check_violation';
  end if;

  update community_join_requests
     set status = case when p_approve then 'approved' else 'rejected' end::request_status,
         decided_by = v_actor, decided_at = now()
   where id = p_request;

  if p_approve then
    insert into community_members (community_id, user_id, role)
    values (v_req.community_id, v_req.user_id, 'member') on conflict do nothing;
    get diagnostics v_rows = row_count;
    if v_rows > 0 then
      update communities set members_count = members_count + 1 where id = v_req.community_id;
    end if;
  end if;

  perform private.notify(v_req.user_id,
    case when p_approve then 'You are in ' else 'Your request was not accepted by ' end
      || (select name from communities where id = v_req.community_id),
    null, 'community', (select slug from communities where id = v_req.community_id));

  return (case when p_approve then 'approved' else 'rejected' end)::request_status;
end $f$;

-- 3. Chat ---------------------------------------------------------------------

-- Reading a conversation, by any route, clears its notifications, so the next
-- message notifies again. The time is the server's, not the phone's.
create or replace function private.conversation_read()
returns trigger language plpgsql security definer set search_path to 'public' as $f$
begin
  new.last_read_at := now();
  update notifications set read = true
   where user_id = new.user_id and type = 'message' and not read
     and data ->> 'conversation_id' = new.conversation_id::text;
  return new;
end $f$;
drop trigger if exists trg_conversation_read on public.conversation_participants;
create trigger trg_conversation_read before update of last_read_at on public.conversation_participants
  for each row execute function private.conversation_read();

create or replace function public.notify_message()
returns trigger language plpgsql security definer set search_path to 'public', 'private', 'extensions' as $f$
declare v_from text;
begin
  select name into v_from from users where id = new.sender_id;

  insert into notifications (user_id, type, title, body, data)
  select p.user_id,
         'message'::notif_type,
         coalesce(v_from, 'Someone') || ' sent you a message',
         coalesce(nullif(left(new.body, 140), ''), 'Sent a picture'),
         jsonb_build_object('conversation_id', new.conversation_id,
                            'kind', 'conversation', 'id', new.conversation_id)
    from conversation_participants p
   where p.conversation_id = new.conversation_id
     and p.user_id <> new.sender_id
     and not exists (
       select 1 from notifications n
        where n.user_id = p.user_id
          and n.type = 'message'
          and n.read = false
          and n.data ->> 'conversation_id' = new.conversation_id::text);
  return new;
end $f$;

create or replace function public.community_messages_notify()
returns trigger language plpgsql security definer set search_path to 'public' as $f$
declare v_mode community_chat_mode; v_name text; v_slug text;
begin
  select chat_mode, name, slug into v_mode, v_name, v_slug from communities where id = new.community_id;
  if v_mode is distinct from 'newsletter' then return new; end if;

  insert into notifications (user_id, type, title, body, data)
  select m.user_id, 'system',
         coalesce(v_name, 'A community') || ' posted an update',
         coalesce(nullif(left(new.body, 140), ''), 'Sent a picture'),
         jsonb_build_object('kind', 'community_chat', 'id', v_slug)
    from community_members m
   where m.community_id = new.community_id
     and m.user_id <> coalesce(new.author_id, '00000000-0000-0000-0000-000000000000'::uuid);

  return new;
end $f$;

create or replace function public.community_suggestions_notify()
returns trigger language plpgsql security definer set search_path to 'public' as $f$
declare v_comm text; v_slug text; v_from text;
begin
  select name, slug into v_comm, v_slug from communities where id = new.community_id;
  select name into v_from from users where id = new.from_user;
  perform private.notify(new.to_user,
    coalesce(v_from, 'Someone') || ' suggested ' || coalesce(v_comm, 'a community'),
    coalesce(new.note, 'Tap to take a look.'), 'community', v_slug);
  return new;
end $f$;

-- New messages arrive while a thread is open, and the Chat badge moves.
do $f$ begin
  alter publication supabase_realtime add table public.messages, public.community_messages;
exception when duplicate_object then null;
end $f$;

-- 4. Direct writes ------------------------------------------------------------

-- A message could be back-dated or pinned to the bottom by sending created_at.
revoke insert, update on public.messages from anon, authenticated;
grant insert (conversation_id, sender_id, body, image_path) on public.messages to authenticated;
revoke insert, update, delete on public.community_messages from anon;
revoke insert, update on public.community_messages from authenticated;
grant insert (community_id, author_id, body, image_path) on public.community_messages to authenticated;

-- Asking and answering go through request_community_membership and
-- decide_join_request; a requester could otherwise approve their own row.
revoke insert, update, delete on public.community_join_requests from anon, authenticated;
revoke insert, update, delete on public.community_suggestions from anon;
revoke update on public.community_suggestions from authenticated;
revoke insert, update, delete on public.event_photos, public.community_photos from anon;

-- Only "read" is the reader's to change.
revoke update on public.notifications from anon, authenticated;
grant update (read) on public.notifications to authenticated;

-- 5. Picture buckets: links still open, but nobody can list the folders ------

drop policy if exists "event pictures are publicly readable" on storage.objects;
drop policy if exists "community pictures are publicly readable" on storage.objects;
-- Uploading with upsert and removing both need to read the row back, so the
-- people who write each folder can still list it.
create policy "a manager lists their own event's pictures" on storage.objects
  for select to authenticated using (
    bucket_id = 'events' and exists (
      select 1 from public.events e
       where e.id = public.storage_event_id(objects.name)
         and private.can_manage_community(private.current_app_user(), e.community_id)));
create policy "an admin lists their own community's pictures" on storage.objects
  for select to authenticated using (
    bucket_id = 'communities'
    and private.is_community_admin(private.current_app_user(), public.storage_community_id(name)));

-- 6. Moderation ---------------------------------------------------------------

-- Every flag's subject_id is the author's account, whatever was flagged, and
-- the console's button says "Suspend author". It used to close message flags
-- and suspend nobody.
create or replace function public.admin_decide_flag(p_flag uuid, p_actor uuid, p_verdict flag_verdict, p_days integer default null)
returns void language plpgsql security definer set search_path to 'public', 'private', 'extensions' as $f$
declare v_subject uuid; v_type text;
begin
    if not exists (select 1 from users
                   where id = p_actor and is_admin and deleted_at is null
                     and account_state <> 'banned') then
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

    update users set account_state = 'suspended', suspended_until = now() + make_interval(days => p_days)
    where id = v_subject;
end;
$f$;

-- On an edit the author is whoever made it, not whoever first wrote the row,
-- so a moderator's change to an event is not held against its creator.
create or replace function public.flag_if_explicit()
returns trigger language plpgsql security definer set search_path to 'public', 'private', 'extensions' as $f$
declare
  v_subject   text := tg_argv[0];
  v_author    uuid;
  v_text      text := '';
  v_column    text;
  v_value     text;
  v_hits      text[];
  v_severity  text;
begin
  execute format('select ($1).%I::uuid', tg_argv[1]) into v_author using new;
  if tg_op = 'UPDATE' then v_author := coalesce(private.current_app_user(), v_author); end if;
  if v_author is null then return new; end if;

  for i in 2 .. array_upper(tg_argv, 1) loop
    v_column := tg_argv[i];
    execute format('select ($1).%I::text', v_column) into v_value using new;
    if v_value is not null then v_text := v_text || ' ' || v_value; end if;
  end loop;

  if btrim(v_text) = '' then return new; end if;

  select array_agg(distinct h.term),
         case when bool_or(h.severity = 'explicit') then 'explicit' else 'suggestive' end
    into v_hits, v_severity
    from moderation_hits(v_text) h;

  if v_hits is null then return new; end if;

  insert into safety_flags (subject_type, subject_id, source, content, auto)
  values (
    v_subject,
    v_author,
    format('auto:%s:%s:%s', v_subject, v_severity, array_to_string(v_hits, ',')),
    left(btrim(v_text), 500),
    true);
  return new;
end $f$;

-- Flag, never hold back: the row is saved either way and a person reviews it.
drop trigger if exists trg_flag_event on public.events;
create trigger trg_flag_event after insert or update of title, description, location on public.events
  for each row execute function public.flag_if_explicit('event', 'created_by', 'title', 'description', 'location');
drop trigger if exists trg_flag_event_suggestion on public.event_suggestions;
create trigger trg_flag_event_suggestion after insert on public.event_suggestions
  for each row execute function public.flag_if_explicit('event_suggestion', 'proposed_by', 'title', 'location');
drop trigger if exists trg_flag_community on public.communities;
create trigger trg_flag_community after insert or update of name, about on public.communities
  for each row execute function public.flag_if_explicit('community', 'created_by', 'name', 'about');

-- 7. Execute rights -----------------------------------------------------------

revoke execute on function private.leave_hidden_events(uuid, uuid), private.conversation_read()
  from public, anon, authenticated;
