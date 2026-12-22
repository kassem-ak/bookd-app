-- Gwin costs money per call. It answered any signed-in account, banned ones
-- included, as often as it was asked.
--
-- The gwin function calls this first, with the service role and the auth id
-- from the caller's verified token. It returns the member, or null for an
-- account that may not use the app, and refuses past 200 calls in an hour.
--
-- Standing is checked here rather than through current_app_user(): that also
-- checks the request's country, and a call from the Edge Function carries the
-- function's country, not the member's.

create table if not exists public.gwin_calls (
  user_id uuid not null references public.users(id) on delete cascade,
  hour    timestamptz not null,
  calls   int not null default 0,
  primary key (user_id, hour)
);
alter table public.gwin_calls enable row level security;
revoke all on public.gwin_calls from public, anon, authenticated;

create or replace function public.gwin_begin_call(p_auth uuid)
 returns uuid
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare v_user uuid; v_calls int;
begin
  select id into v_user from users
   where auth_id = p_auth and deleted_at is null and account_state <> 'banned'
     and (account_state <> 'suspended' or (suspended_until is not null and suspended_until <= now()));
  if v_user is null then return null; end if;

  delete from gwin_calls where hour < now() - interval '1 day';
  insert into gwin_calls (user_id, hour, calls) values (v_user, date_trunc('hour', now()), 1)
  on conflict (user_id, hour) do update set calls = gwin_calls.calls + 1
  returning calls into v_calls;
  if v_calls > 200 then
    raise exception 'Too many requests for now. Try again in an hour.';
  end if;
  return v_user;
end $function$;
revoke all on function public.gwin_begin_call(uuid) from public, anon, authenticated;
grant execute on function public.gwin_begin_call(uuid) to service_role;
