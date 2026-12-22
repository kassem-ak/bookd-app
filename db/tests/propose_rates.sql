-- ============================================================================
-- BOOK'D — one admin_propose_rates (2026-12-22_drop_old_propose_rates.sql)
--
-- Run after the migration:
--   psql "$DATABASE_URL" -f db/tests/propose_rates.sql
--
-- SAFE AGAINST PRODUCTION: the block always ends by raising, so everything it
-- wrote is discarded. Success is an error whose message starts with
-- ALL PROPOSE-RATES CHECKS PASSED; a failure starts with FAIL. It never gets
-- as far as opening a proposal.
-- ============================================================================

do $$
declare
  a_act uuid; v_err text; v_pass int := 0;
begin
  if (select count(*) from pg_proc where proname = 'admin_propose_rates') <> 1
     or not exists (select 1 from pg_proc where oid = 'public.admin_propose_rates(uuid,jsonb,date,jsonb)'::regprocedure
                     and proacl::text = '{postgres=X/postgres,service_role=X/postgres}') then
    raise exception 'FAIL expected only the four-argument admin_propose_rates, grants unchanged';
  end if;
  v_pass := v_pass + 1;

  -- Every key the old version accepted is still accepted.
  if exists (select 1 from platform_margins m where not exists (select 1 from rate_keys k where k.key = m.key::text)) then
    raise exception 'FAIL a commission rate is missing from rate_keys';
  end if;
  v_pass := v_pass + 1;

  insert into users (name, is_admin, account_state) values ('zz test active admin', true, 'active') returning id into a_act;

  -- Three named arguments (how the old one was called) now reach the function
  -- body instead of failing as "not unique".
  begin perform admin_propose_rates(p_actor => a_act, p_rates => '{"session":1000}'::jsonb,
                                    p_effective_from => current_date - 1); v_err := null;
  exception when others then v_err := sqlerrm; end;
  if v_err is distinct from 'new rates start today or later, never in the past' then
    raise exception 'FAIL three-argument call: %', coalesce(v_err, 'no error');
  end if;
  begin perform admin_propose_rates(a_act, '{"session":1000}'::jsonb, current_date - 1); v_err := null;
  exception when others then v_err := sqlerrm; end;
  if v_err is distinct from 'new rates start today or later, never in the past' then
    raise exception 'FAIL positional three-argument call: %', coalesce(v_err, 'no error');
  end if;
  v_pass := v_pass + 1;

  -- The console's four-argument call, and the same checks as before.
  begin perform admin_propose_rates(p_actor => a_act, p_rates => '{"zz_nope":1000}'::jsonb,
                                    p_effective_from => current_date, p_new_keys => '[]'::jsonb); v_err := null;
  exception when others then v_err := sqlerrm; end;
  if v_err is distinct from 'no such commission rate: zz_nope' then
    raise exception 'FAIL unknown key: %', coalesce(v_err, 'no error');
  end if;
  begin perform admin_propose_rates(a_act, '{"session":20000}'::jsonb, current_date); v_err := null;
  exception when others then v_err := sqlerrm; end;
  if v_err is distinct from 'a commission rate is between 0 and 100 percent' then
    raise exception 'FAIL out-of-range rate: %', coalesce(v_err, 'no error');
  end if;
  begin perform admin_propose_rates(a_act, '{}'::jsonb, current_date); v_err := null;
  exception when others then v_err := sqlerrm; end;
  if v_err is distinct from 'name at least one rate to change' then
    raise exception 'FAIL empty rates: %', coalesce(v_err, 'no error');
  end if;
  begin perform admin_propose_rates(gen_random_uuid(), '{"session":1000}'::jsonb, current_date); v_err := null;
  exception when others then v_err := sqlerrm; end;
  if v_err is distinct from 'only an active admin can propose commission rates' then
    raise exception 'FAIL unknown actor: %', coalesce(v_err, 'no error');
  end if;
  v_pass := v_pass + 1;

  raise exception 'ALL PROPOSE-RATES CHECKS PASSED (% groups)', v_pass;
end $$;
