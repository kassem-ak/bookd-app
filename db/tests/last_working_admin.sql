-- ============================================================================
-- BOOK'D — the last working admin stays, and only a working admin skips the
-- region block (2026-12-22_last_working_admin.sql)
--
-- Run after the migration:
--   psql "$DATABASE_URL" -f db/tests/last_working_admin.sql
--
-- SAFE AGAINST PRODUCTION: the block always ends by raising, so everything it
-- wrote is discarded. Success is an error whose message starts with
-- ALL LAST-WORKING-ADMIN CHECKS PASSED; a failure starts with FAIL. It prints
-- no account data. Inside the doomed transaction it suspends every real admin
-- and switches the region policy to an empty allow list.
-- ============================================================================

do $$
declare
  a1 uuid; a2 uuid; r_id uuid; r_auth uuid;
  v_pass int := 0; v_err text;
  c_last constant text := 'refusing to take away the last working platform administrator';
begin
  insert into users (name, is_admin, account_state) values ('zz test admin one', true, 'active') returning id into a1;
  insert into users (name, is_admin, account_state) values ('zz test admin two', true, 'active') returning id into a2;

  -- A real admin, used only for the region check, by id; nothing about them is printed.
  select id, auth_id into r_id, r_auth from users
   where is_admin and deleted_at is null and auth_id is not null and active_admin(id) limit 1;

  -- 1. With fixture admins able to act, every real admin can be suspended.
  update users set account_state = 'suspended', suspended_until = null
   where is_admin and deleted_at is null and id not in (a1, a2);
  update users set account_state = 'suspended', suspended_until = now() + interval '1 day' where id = a2;
  if (select count(*) from users where is_admin and active_admin(id)) <> 1 then
    raise exception 'FAIL fixture: expected a1 to be the only working admin';
  end if;
  v_pass := v_pass + 1;

  -- 2. a1 is the last working admin: nothing may take that away.
  begin update users set account_state = 'suspended', suspended_until = null where id = a1; v_err := null;
  exception when others then v_err := sqlerrm; end;
  if v_err is distinct from c_last then raise exception 'FAIL open-ended suspension: %', coalesce(v_err, 'allowed'); end if;

  begin update users set account_state = 'suspended', suspended_until = now() + interval '1 day' where id = a1; v_err := null;
  exception when others then v_err := sqlerrm; end;
  if v_err is distinct from c_last then raise exception 'FAIL running suspension: %', coalesce(v_err, 'allowed'); end if;

  begin update users set account_state = 'banned' where id = a1; v_err := null;
  exception when others then v_err := sqlerrm; end;
  if v_err is distinct from c_last then raise exception 'FAIL ban: %', coalesce(v_err, 'allowed'); end if;

  begin update users set account_state = 'paused' where id = a1; v_err := null;
  exception when others then v_err := sqlerrm; end;
  if v_err is distinct from c_last then raise exception 'FAIL pause: %', coalesce(v_err, 'allowed'); end if;

  begin update users set is_admin = false where id = a1; v_err := null;
  exception when others then v_err := sqlerrm; end;
  if v_err is distinct from c_last then raise exception 'FAIL clearing is_admin: %', coalesce(v_err, 'allowed'); end if;

  begin update users set deleted_at = now() where id = a1; v_err := null;
  exception when others then v_err := sqlerrm; end;
  if v_err is distinct from c_last then raise exception 'FAIL soft delete: %', coalesce(v_err, 'allowed'); end if;

  begin delete from users where id = a1; v_err := null;
  exception when others then v_err := sqlerrm; end;
  if v_err is distinct from c_last then raise exception 'FAIL delete: %', coalesce(v_err, 'allowed'); end if;

  if not active_admin(a1) then raise exception 'FAIL a1 lost working status'; end if;
  v_pass := v_pass + 1;

  -- 3. Changes that leave a1 working are fine.
  update users set name = 'zz test admin one renamed' where id = a1;
  update users set account_state = 'suspended', suspended_until = now() - interval '1 minute' where id = a1;
  update users set account_state = 'active', suspended_until = null where id = a1;
  v_pass := v_pass + 1;

  -- 4. An admin who cannot act can lose admin rights while others remain.
  update users set is_admin = false where id = a2;
  update users set is_admin = true where id = a2;
  -- And once a2 can act again, a1 can be suspended.
  update users set account_state = 'active', suspended_until = null where id = a2;
  update users set account_state = 'suspended', suspended_until = null where id = a1;
  update users set account_state = 'active' where id = a1;
  v_pass := v_pass + 1;

  -- 5. Region block: only an admin who can act skips it.
  if r_id is not null then
    update geo_policy set mode = 'allow_list', unknown_allowed = false where id;
    perform admin_set_geo_country(a1, 'ZZ', false);
    perform set_config('request.headers', '{"cf-ipcountry":"ZZ"}', true);
    perform set_config('request.jwt.claim.sub', r_auth::text, true);

    update users set account_state = 'active', suspended_until = null where id = r_id;
    if not geo_allowed() then raise exception 'FAIL a working admin was region-blocked'; end if;

    update users set account_state = 'suspended', suspended_until = null where id = r_id;
    if geo_allowed() then raise exception 'FAIL a suspended admin skipped the region block'; end if;

    update users set account_state = 'suspended', suspended_until = now() - interval '1 minute' where id = r_id;
    if not geo_allowed() then raise exception 'FAIL an admin with a lapsed suspension was region-blocked'; end if;

    update users set account_state = 'paused' where id = r_id;
    if geo_allowed() then raise exception 'FAIL a paused admin skipped the region block'; end if;

    update users set account_state = 'active' where id = r_id;
    perform admin_set_geo_country(a1, 'ZZ', true);
    update users set account_state = 'suspended', suspended_until = null where id = r_id;
    if not geo_allowed() then raise exception 'FAIL a listed country was blocked'; end if;
    v_pass := v_pass + 1;
  end if;

  raise exception 'ALL LAST-WORKING-ADMIN CHECKS PASSED (% groups)', v_pass;
end $$;
