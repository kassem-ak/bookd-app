-- Ratings that come from a session, and reach the coach's profile.
--
-- Replaces 2026-09-23_ratings_and_private_feedback.sql, which never ran here:
-- anybody could rate anybody, members had no way to rate at all, and nothing
-- wrote the averages that Discover sorts on.
--
--   member -> coach    one number, attitude
--   member -> member   the same number, after a partner session
--   coach -> trainee   the same number, a second one for skill, and a private
--                      note
--
-- `reviews` is publicly readable, so the note is not a column on it. It has its
-- own table that only the two people can read.

alter table public.reviews
  add column if not exists skill_stars int,
  add column if not exists booking_id uuid references public.bookings(id) on delete cascade,
  add column if not exists partner_session_id uuid references public.partner_sessions(id) on delete cascade;
alter table public.reviews drop constraint if exists reviews_skill_stars_range;
alter table public.reviews add constraint reviews_skill_stars_range
  check (skill_stars is null or skill_stars between 1 and 5);

-- One rating per person per session, instead of one per pair for ever.
alter table public.reviews drop constraint if exists reviews_subject_id_author_id_key;
create unique index if not exists reviews_one_per_booking
  on public.reviews (booking_id, author_id) where booking_id is not null;
create unique index if not exists reviews_one_per_partner_session
  on public.reviews (partner_session_id, author_id) where partner_session_id is not null;
create index if not exists reviews_subject_idx on public.reviews (subject_id);

-- rate_session is the only way in.
drop policy if exists reviews_author on public.reviews;
revoke insert, update, delete, truncate on public.reviews from anon, authenticated;

create table if not exists public.session_feedback (
  id           uuid primary key default gen_random_uuid(),
  session_id   uuid not null,
  session_kind text not null default 'coach',
  author_id    uuid not null references public.users(id) on delete cascade,
  subject_id   uuid not null references public.users(id) on delete cascade,
  body         text not null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint session_feedback_body_not_blank check (btrim(body) <> ''),
  constraint session_feedback_not_self check (author_id <> subject_id),
  constraint session_feedback_kind check (session_kind in ('coach', 'partner')),
  unique (session_id, author_id)
);
create index if not exists session_feedback_subject_idx
  on public.session_feedback (subject_id, created_at desc);
alter table public.session_feedback enable row level security;
drop policy if exists session_feedback_parties_read on public.session_feedback;
create policy session_feedback_parties_read on public.session_feedback for select
  using (author_id = private.current_app_user() or subject_id = private.current_app_user());
revoke all on public.session_feedback from anon, authenticated;
grant select on public.session_feedback to authenticated;
grant all on public.session_feedback to service_role;

-- ---------------------------------------------------------------- the averages

-- The two guards below keep a coach from writing these; this is the one writer.
-- Only sessions since the profile was made count: stopping and coming back
-- starts from zero, as the app says it does.
create or replace function private.refresh_coach_stats(p_coach uuid)
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  perform set_config('app.coach_stats', 'on', true);
  update coach_profiles c
     set rating_avg = coalesce(r.average, 0), reviews_count = r.n,
         sessions_count = (select count(*) from bookings b
                            where b.coach_id = c.user_id and b.status = 'completed'
                              and b.scheduled_for >= c.created_at)
    from (select round(avg(v.stars), 2) as average, count(*)::int as n
            from reviews v
            join bookings b on b.id = v.booking_id
            join coach_profiles k on k.user_id = b.coach_id
           where b.coach_id = p_coach and v.subject_id = p_coach
             and b.scheduled_for >= k.created_at) r
   where c.user_id = p_coach;
  perform set_config('app.coach_stats', 'off', true);
end $function$;
revoke all on function private.refresh_coach_stats(uuid) from public, anon, authenticated;

create or replace function public.guard_coach_profile()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'private', 'extensions'
as $function$
begin
  if current_setting('role', true) = 'service_role' then return new; end if;
  if current_setting('app.coach_stats', true) = 'on' then return new; end if;
  if (new.verified is distinct from old.verified
      or new.boosted is distinct from old.boosted
      or new.rating_avg is distinct from old.rating_avg
      or new.reviews_count is distinct from old.reviews_count
      or new.sessions_count is distinct from old.sessions_count
      or new.subscription_status is distinct from old.subscription_status)
     and not is_platform_admin() then
    raise exception 'verification, boost and rating are not self-writable';
  end if;
  return new;
end $function$;

create or replace function public.guard_coach_profile_privileges()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'private', 'extensions'
as $function$
begin
  if current_setting('role', true) = 'service_role' then return new; end if;
  if tg_op = 'UPDATE' and current_setting('app.coach_stats', true) = 'on' then return new; end if;

  if tg_op = 'INSERT' then
    if not is_platform_admin() then
      new.user_id := current_app_user();
      new.sessions_count := 0;
      new.rating_avg := 0;
      new.reviews_count := 0;
      new.boosted := false;
      new.verified := false;
      new.subscription_status := 'active';
      new.sub_period_end := null;
    end if;
    return new;
  end if;

  if not is_platform_admin()
     and (new.sessions_count is distinct from old.sessions_count
       or new.rating_avg is distinct from old.rating_avg
       or new.reviews_count is distinct from old.reviews_count
       or new.boosted is distinct from old.boosted
       or new.verified is distinct from old.verified
       or new.subscription_status is distinct from old.subscription_status
       or new.sub_period_end is distinct from old.sub_period_end) then
    raise exception 'coach verification, ratings and subscription fields are platform-managed';
  end if;
  return new;
end $function$;

create or replace function private.reviews_changed()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  perform private.refresh_coach_stats(case when tg_op = 'DELETE' then old.subject_id else new.subject_id end);
  return null;
end $function$;
revoke all on function private.reviews_changed() from public, anon, authenticated;
drop trigger if exists trg_reviews_coach_stats on public.reviews;
create trigger trg_reviews_coach_stats after insert or update or delete on public.reviews
  for each row execute function private.reviews_changed();

create or replace function private.booking_completed_stats()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  perform private.refresh_coach_stats(new.coach_id);
  return null;
end $function$;
revoke all on function private.booking_completed_stats() from public, anon, authenticated;
drop trigger if exists trg_bookings_coach_stats on public.bookings;
create trigger trg_bookings_coach_stats after update of status on public.bookings
  for each row when (old.status is distinct from new.status and 'completed' in (old.status, new.status))
  execute function private.booking_completed_stats();

select private.refresh_coach_stats(user_id) from public.coach_profiles;

-- ---------------------------------------------------------------- leaving one

create or replace function public.rate_session(
  p_session uuid, p_stars int, p_skill_stars int default null,
  p_feedback text default null, p_kind text default 'coach')
 returns table(subject_id uuid, stars int, skill_stars int)
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
#variable_conflict use_column
declare
  v_me      uuid := require_app_user();
  v_row     bookings%rowtype;
  v_partner partner_sessions%rowtype;
  v_subject uuid;
  v_coach   boolean := false;
begin
  if p_stars is null or p_stars not between 1 and 5 then
    raise exception 'A rating is between 1 and 5.';
  end if;

  if p_kind = 'partner' then
    select * into v_partner from partner_sessions s where s.id = p_session;
    if v_partner.id is null or v_me not in (v_partner.proposer_id, v_partner.partner_id) then
      raise exception 'That session is not yours.';
    end if;
    v_subject := case when v_me = v_partner.proposer_id then v_partner.partner_id else v_partner.proposer_id end;
    if v_partner.status <> 'accepted' then
      raise exception 'That session did not go ahead, so there is nothing to rate.';
    end if;
    if v_partner.scheduled_for > now() then
      raise exception 'That session has not happened yet.';
    end if;
  else
    select * into v_row from bookings b where b.id = p_session;
    if v_row.id is null or v_me not in (v_row.client_id, v_row.coach_id) then
      raise exception 'That session is not yours.';
    end if;
    v_coach := v_me = v_row.coach_id;
    v_subject := case when v_coach then v_row.client_id else v_row.coach_id end;
    if v_row.status in ('cancelled', 'no_show') then
      raise exception 'That session did not go ahead, so there is nothing to rate.';
    end if;
    if v_row.status <> 'completed' then
      raise exception 'You can rate it once you have both said it happened.';
    end if;
  end if;

  if not v_coach and (p_skill_stars is not null or p_feedback is not null) then
    raise exception 'Only a coach records a skill rating or private feedback.';
  end if;
  if p_skill_stars is not null and p_skill_stars not between 1 and 5 then
    raise exception 'A skill rating is between 1 and 5.';
  end if;

  if p_kind = 'partner' then
    insert into reviews (subject_id, author_id, stars, partner_session_id)
    values (v_subject, v_me, p_stars, p_session)
    on conflict (partner_session_id, author_id) where partner_session_id is not null
    do update set stars = excluded.stars;
  else
    insert into reviews (subject_id, author_id, stars, skill_stars, booking_id)
    values (v_subject, v_me, p_stars, p_skill_stars, p_session)
    on conflict (booking_id, author_id) where booking_id is not null
    do update set stars = excluded.stars, skill_stars = coalesce(excluded.skill_stars, reviews.skill_stars);
  end if;

  if nullif(btrim(coalesce(p_feedback, '')), '') is not null then
    insert into session_feedback (session_id, session_kind, author_id, subject_id, body)
    values (p_session, 'coach', v_me, v_subject, btrim(p_feedback))
    on conflict (session_id, author_id) do update set body = excluded.body, updated_at = now();
  end if;

  return query select v_subject, p_stars, p_skill_stars;
end $function$;
revoke all on function public.rate_session(uuid, int, int, text, text) from public, anon;
grant execute on function public.rate_session(uuid, int, int, text, text) to authenticated;
