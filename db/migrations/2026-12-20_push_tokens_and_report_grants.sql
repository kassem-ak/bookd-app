-- 1. Registering a phone for push.
--
-- The app upserted push_tokens directly. When a phone moved to another account
-- the old row belonged to the previous account, the row policy refused the
-- update (42501), and the previous account's notifications kept arriving on
-- the new person's phone. This moves the token to whoever registers it.
create or replace function public.register_push_token(p_token text, p_platform text)
 returns void
 language plpgsql
 security definer
 set search_path to 'public', 'private'
as $function$
declare v_user uuid := private.current_app_user();
begin
  if v_user is null then raise exception 'Sign in first.'; end if;
  if p_token is null or length(p_token) not between 10 and 200 then
    raise exception 'That is not a push token.';
  end if;
  insert into push_tokens (token, user_id, platform, last_seen_at)
  values (p_token, v_user,
          case when p_platform in ('ios', 'android', 'web') then p_platform else 'unknown' end, now())
  on conflict (token) do update
    set user_id = excluded.user_id, platform = excluded.platform, last_seen_at = now();
end $function$;
revoke all on function public.register_push_token(text, text) from public, anon;
grant execute on function public.register_push_token(text, text) to authenticated;

-- Nothing signed out has a token to write.
revoke insert, update, delete on public.push_tokens from anon;

-- 2. Reports and sport requests took any column the caller sent, so a report
--    could arrive already decided and a request already approved with votes.
--    Only what the app sends stays writable; admins decide through the console.
revoke insert on public.reports from anon, authenticated;
grant insert (reporter_id, subject_id, reason, summary) on public.reports to authenticated;
revoke insert on public.sport_requests from anon, authenticated;
grant insert (name, kind, requested_by) on public.sport_requests to authenticated;
