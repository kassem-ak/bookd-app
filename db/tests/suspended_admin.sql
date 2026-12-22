-- ============================================================================
-- BOOK'D — a suspended admin cannot act (2026-12-22_suspended_admin_check.sql)
--
-- Run after the migration:
--   psql "$DATABASE_URL" -f db/tests/suspended_admin.sql
--
-- SAFE AGAINST PRODUCTION, like release_invariants.sql: the block always ends
-- by raising, so everything it wrote is discarded. Success is an error whose
-- message starts with ALL SUSPENDED-ADMIN CHECKS PASSED; a failure starts with
-- FAIL. It prints counts and function names only, never account data.
--
-- For the last-admin case it briefly marks every real admin suspended, inside
-- the same doomed transaction, so the fixture admin is the only one who can act.
-- ============================================================================

do $$
declare
  v_log  text := '';
  v_pass int  := 0;
  a_act uuid; a_susp uuid; a_run uuid; a_lapsed uuid; a_ban uuid; a_paused uuid; a_del uuid; m_user uuid;
  v_report uuid;
  f record;
  v_call text;
  v_nobody text; v_err text;
  v_actor uuid;
  v_n int;
  v_skip int := 0;
begin
  insert into users (name, is_admin, account_state, suspended_until, deleted_at) values
    ('zz test active admin',    true,  'active',    null,                   null) returning id into a_act;
  insert into users (name, is_admin, account_state, suspended_until) values
    ('zz test suspended admin', true,  'suspended', null) returning id into a_susp;
  insert into users (name, is_admin, account_state, suspended_until) values
    ('zz test running admin',   true,  'suspended', now() + interval '1 day') returning id into a_run;
  insert into users (name, is_admin, account_state, suspended_until) values
    ('zz test lapsed admin',    true,  'suspended', now() - interval '1 day') returning id into a_lapsed;
  insert into users (name, is_admin, account_state) values
    ('zz test banned admin',    true,  'banned') returning id into a_ban;
  insert into users (name, is_admin, account_state) values
    ('zz test paused admin',    true,  'paused') returning id into a_paused;
  insert into users (name, is_admin, account_state, deleted_at) values
    ('zz test deleted admin',   true,  'active', now()) returning id into a_del;
  insert into users (name, is_admin, account_state) values
    ('zz test member',          false, 'active') returning id into m_user;

  -- 1. The shared check.
  if not (active_admin(a_act) and active_admin(a_lapsed)
          and not active_admin(a_susp) and not active_admin(a_run) and not active_admin(a_ban)
          and not active_admin(a_paused) and not active_admin(a_del) and not active_admin(m_user)
          and not active_admin(null)) then
    raise exception 'FAIL active_admin truth table';
  end if;
  v_pass := v_pass + 1;

  if has_function_privilege('anon', 'public.active_admin(uuid)', 'execute')
     or has_function_privilege('authenticated', 'public.active_admin(uuid)', 'execute')
     or not has_function_privilege('service_role', 'public.active_admin(uuid)', 'execute') then
    raise exception 'FAIL active_admin grants';
  end if;
  v_pass := v_pass + 1;

  -- 2. Every function with a p_actor that checks it through active_admin: a
  --    suspended actor gets exactly the refusal an unknown id gets; an active or
  --    lapsed one gets past it. Other arguments are null, so a call that passes
  --    the check stops at the next validation (or writes into this doomed
  --    transaction).
  v_n := 0;
  for f in
    select p.oid, p.proname,
           (select string_agg(format('%I => %s', a.n,
                     case when a.n = 'p_actor' then '$1' else 'null::' || format_type(a.t, null) end), ', ')
              from unnest(p.proargnames, p.proargtypes::oid[]) a(n, t)) as args
      from pg_proc p join pg_namespace s on s.oid = p.pronamespace
     where s.nspname = 'public' and p.prokind = 'f'
       and 'p_actor' = any (p.proargnames)
       and pg_get_functiondef(p.oid) ~ 'active_admin\(p_actor\)'
     order by p.proname, p.oid
  loop
    v_call := format('select public.%I(%s)', f.proname, f.args);
    v_n := v_n + 1;

    begin execute v_call using gen_random_uuid(); v_nobody := null;
    exception when others then v_nobody := sqlerrm; end;
    -- An overload whose sibling has a default for the extra argument cannot be
    -- called at all (admin_propose_rates/3), so there is nothing to test.
    if v_nobody ~ 'is not unique' then
      v_skip := v_skip + 1;
      continue;
    end if;
    if v_nobody is null or v_nobody !~ 'active admin' then
      raise exception 'FAIL % did not refuse an unknown actor first (%)', f.proname, coalesce(v_nobody, 'no error');
    end if;

    foreach v_actor in array array[a_susp, a_run, a_ban, a_paused, a_del, m_user] loop
      begin execute v_call using v_actor; v_err := null;
      exception when others then v_err := sqlerrm; end;
      if v_err is distinct from v_nobody then
        raise exception 'FAIL % did not refuse a non-working actor (%)', f.proname, coalesce(v_err, 'no error');
      end if;
    end loop;

    -- Purging guests would really delete auth users; it is covered by the
    -- refusals above.
    if f.proname <> 'admin_purge_guests' then
      foreach v_actor in array array[a_act, a_lapsed] loop
        begin execute v_call using v_actor; v_err := null;
        exception when others then v_err := sqlerrm; end;
        if v_err is not distinct from v_nobody then
          raise exception 'FAIL % refused a working admin', f.proname;
        end if;
      end loop;
    end if;
  end loop;
  if v_n < 47 then
    raise exception 'FAIL only % admin functions found; expected 47 (32 edited, 15 already on active_admin; the old admin_propose_rates overload is gone)', v_n;
  end if;
  v_log := v_log || format(' functions=%s uncallable=%s', v_n, v_skip);
  v_pass := v_pass + 1;

  -- No function still checks its actor inline.
  select count(*) into v_n from pg_proc p join pg_namespace s on s.oid = p.pronamespace
   where s.nspname = 'public' and p.prokind = 'f' and p.proname <> 'active_admin'
     and pg_get_functiondef(p.oid) ~ 'id = p_actor and is_admin';
  if v_n > 0 then
    raise exception 'FAIL % function(s) still check the actor inline', v_n;
  end if;
  v_pass := v_pass + 1;

  -- 3. Reinstating.
  begin perform admin_reinstate_user(a_act, a_act); v_err := null;
  exception when others then v_err := sqlerrm; end;
  if v_err is distinct from 'an admin cannot reinstate their own account' then
    raise exception 'FAIL self-reinstate by an active admin: %', coalesce(v_err, 'allowed');
  end if;
  begin perform admin_reinstate_user(a_susp, a_susp); v_err := null;
  exception when others then v_err := sqlerrm; end;
  if v_err is distinct from 'only an active admin can reinstate an account' then
    raise exception 'FAIL self-reinstate by a suspended admin: %', coalesce(v_err, 'allowed');
  end if;
  perform admin_reinstate_user(a_run, a_act);
  if (select account_state from users where id = a_run) <> 'active' then
    raise exception 'FAIL an active admin could not reinstate a suspended one';
  end if;
  update users set account_state = 'suspended', suspended_until = now() + interval '1 day' where id = a_run;
  v_pass := v_pass + 1;

  -- 4. Last working admin. Every other admin is suspended for the rest of this
  --    transaction, so a_act is the only one who can act.
  update users set account_state = 'suspended', suspended_until = null
   where is_admin and deleted_at is null and account_state = 'active' and id <> a_act;
  if (select count(*) from users where is_admin and active_admin(id)) <> 2 then  -- a_act, a_lapsed
    raise exception 'FAIL fixture: expected two working admins';
  end if;
  update users set account_state = 'suspended', suspended_until = null where id = a_lapsed;

  -- Nobody else can sanction them...
  insert into reports (subject_id, reason) values (a_act, 'zz test') returning id into v_report;
  begin perform admin_decide_report(v_report, a_susp, 'ban', null); v_err := null;
  exception when others then v_err := sqlerrm; end;
  if v_err is distinct from 'only an active admin can decide a report' then
    raise exception 'FAIL a suspended admin decided a report on the last working admin: %', coalesce(v_err, 'allowed');
  end if;
  -- ...nor can they sanction themselves...
  begin perform admin_decide_report(v_report, a_act, 'ban', null); v_err := null;
  exception when others then v_err := sqlerrm; end;
  if v_err is distinct from 'an admin cannot sanction their own account' then
    raise exception 'FAIL the last working admin sanctioned themselves: %', coalesce(v_err, 'allowed');
  end if;
  -- ...and they can still sanction a suspended admin, though no one else can act.
  insert into reports (subject_id, reason) values (a_susp, 'zz test') returning id into v_report;
  perform admin_decide_report(v_report, a_act, 'ban', null);
  if (select account_state from users where id = a_susp) <> 'banned' then
    raise exception 'FAIL the last working admin could not ban a suspended admin';
  end if;
  insert into safety_flags (subject_type, subject_id) values ('user', a_run) returning id into v_report;
  perform admin_decide_flag(v_report, a_act, 'suspended', 30);
  if (select suspended_until from users where id = a_run) < now() + interval '29 days' then
    raise exception 'FAIL the last working admin could not extend a suspension';
  end if;
  v_pass := v_pass + 1;

  raise exception 'ALL SUSPENDED-ADMIN CHECKS PASSED (% groups;%)', v_pass, v_log;
end $$;
