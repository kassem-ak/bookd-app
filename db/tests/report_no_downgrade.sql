-- ============================================================================
-- BOOK'D — a report never softens a sanction (2026-12-22_report_no_downgrade.sql)
--
-- Run after the migration:
--   psql "$DATABASE_URL" -f db/tests/report_no_downgrade.sql
--
-- SAFE AGAINST PRODUCTION: the block always ends by raising, so everything it
-- wrote is discarded. Success is an error whose message starts with
-- ALL REPORT-SANCTION CHECKS PASSED; a failure starts with FAIL. It prints no
-- account data.
-- ============================================================================

do $$
declare
  a_act uuid; u uuid; v_report uuid; v_pass int := 0;
  v_state account_status; v_until timestamptz;
begin
  insert into users (name, is_admin, account_state) values ('zz test active admin', true, 'active')
    returning id into a_act;

  -- 1. A ban is not turned into a suspension.
  insert into users (name, account_state) values ('zz test banned', 'banned') returning id into u;
  insert into reports (subject_id, reason) values (u, 'zz test') returning id into v_report;
  perform admin_decide_report(v_report, a_act, 'suspend', 7);
  select account_state, suspended_until into v_state, v_until from users where id = u;
  if v_state <> 'banned' or v_until is not null then
    raise exception 'FAIL suspend softened a ban (% %)', v_state, v_until;
  end if;
  v_pass := v_pass + 1;

  -- 2. An open-ended suspension keeps no end.
  insert into users (name, account_state, suspended_until) values ('zz test open', 'suspended', null) returning id into u;
  insert into reports (subject_id, reason) values (u, 'zz test') returning id into v_report;
  perform admin_decide_report(v_report, a_act, 'suspend', 7);
  select account_state, suspended_until into v_state, v_until from users where id = u;
  if v_state <> 'suspended' or v_until is not null then
    raise exception 'FAIL suspend gave an open-ended suspension an end';
  end if;
  v_pass := v_pass + 1;

  -- 3. A longer suspension is not cut short.
  insert into users (name, account_state, suspended_until) values ('zz test long', 'suspended', now() + interval '100 days') returning id into u;
  insert into reports (subject_id, reason) values (u, 'zz test') returning id into v_report;
  perform admin_decide_report(v_report, a_act, 'suspend', 7);
  select suspended_until into v_until from users where id = u;
  if v_until < now() + interval '99 days' then
    raise exception 'FAIL suspend cut a longer suspension short';
  end if;
  v_pass := v_pass + 1;

  -- 4. A shorter suspension is lengthened.
  insert into users (name, account_state, suspended_until) values ('zz test short', 'suspended', now() + interval '1 day') returning id into u;
  insert into reports (subject_id, reason) values (u, 'zz test') returning id into v_report;
  perform admin_decide_report(v_report, a_act, 'suspend', 30);
  select suspended_until into v_until from users where id = u;
  if v_until < now() + interval '29 days' then
    raise exception 'FAIL suspend did not lengthen a shorter suspension';
  end if;
  v_pass := v_pass + 1;

  -- 5. An active account is suspended for the given length.
  insert into users (name, account_state) values ('zz test active', 'active') returning id into u;
  insert into reports (subject_id, reason) values (u, 'zz test') returning id into v_report;
  perform admin_decide_report(v_report, a_act, 'suspend', 7);
  select account_state, suspended_until into v_state, v_until from users where id = u;
  if v_state <> 'suspended' or v_until not between now() + interval '6 days' and now() + interval '8 days' then
    raise exception 'FAIL suspend of an active account (% %)', v_state, v_until;
  end if;
  v_pass := v_pass + 1;

  -- 6. A ban replaces a suspension and clears its end.
  insert into reports (subject_id, reason) values (u, 'zz test') returning id into v_report;
  perform admin_decide_report(v_report, a_act, 'ban', null);
  select account_state, suspended_until into v_state, v_until from users where id = u;
  if v_state <> 'banned' or v_until is not null then
    raise exception 'FAIL ban of a suspended account (% %)', v_state, v_until;
  end if;
  v_pass := v_pass + 1;

  -- 7. Dismiss changes nothing.
  insert into reports (subject_id, reason) values (u, 'zz test') returning id into v_report;
  perform admin_decide_report(v_report, a_act, 'dismiss', null);
  if (select account_state from users where id = u) <> 'banned' then
    raise exception 'FAIL dismiss changed the account';
  end if;
  v_pass := v_pass + 1;

  raise exception 'ALL REPORT-SANCTION CHECKS PASSED (% checks)', v_pass;
end $$;
