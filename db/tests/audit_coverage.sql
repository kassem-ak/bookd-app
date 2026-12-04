-- ============================================================================
-- BOOK'D — audit coverage
--
-- Tests for gaps identified during the security/privacy audit:
--   1. Location privacy (users.location restricted, people_on_the_map respects it)
--   2. Content moderation (moderation_terms not readable, safety_flags exists)
--   3. Community chat RLS (community_messages scoped to membership)
--   4. Module visibility gate (app_modules read-only, my_modules returns released)
--   5. Ban/suspension enforcement (current_app_user raises for banned users)
--
-- Run:  psql "$DATABASE_URL" -f db/tests/audit_coverage.sql
--       (or paste the whole file into the Supabase SQL editor)
--
-- SAFE AGAINST PRODUCTION. The block seeds its own fixture and then *always*
-- ends by raising, so everything it wrote is discarded whether or not the
-- caller honours an explicit ROLLBACK. Success looks like an error whose
-- message starts with ALL AUDIT CHECKS PASSED.
--
-- A real failure raises a message starting with FAIL.
-- ============================================================================

do $$
declare
  v_log   text := '';
  v_pass  int  := 0;
  v_err   text;
  v_n     int;
  v_auth  uuid := gen_random_uuid();
  v_auth2 uuid := gen_random_uuid();
  v_me    uuid;
  v_other uuid;
  v_comm  uuid;
  v_bool  boolean;
begin
  ------------------------------------------------------------------ fixture
  insert into auth.users (id) values (v_auth), (v_auth2);

  set local role service_role;

  select id into v_me    from users where auth_id = v_auth;
  select id into v_other from users where auth_id = v_auth2;

  if v_me is null or v_other is null then
    raise exception 'FAIL 0: auth.users signup trigger did not create public.users rows';
  end if;

  update users set name = 'ZZ Audit User',  city = 'Beirut' where id = v_me;
  update users set name = 'ZZ Audit Other', city = 'Beirut' where id = v_other;

  -- =========================================================================
  -- 1. LOCATION PRIVACY
  -- =========================================================================

  -- 1a. The users.location column must NOT be readable by authenticated users.
  --     This is a column-level privilege check, so it runs outside of RLS as
  --     the caller role (same approach as release_invariants group 8).
  reset role;
  if exists (
    select 1 from information_schema.column_privileges
     where table_schema = 'public' and table_name = 'users'
       and column_name = 'location'
       and grantee in ('anon', 'authenticated')
       and privilege_type = 'SELECT'
  ) then
    raise exception 'FAIL 1a: anon/authenticated can SELECT users.location — column should be restricted';
  end if;
  v_pass := v_pass + 1;
  v_log := v_log || E'\n  PASS 1a users.location not readable by client roles';

  -- 1b. The people_on_the_map() function must exist. We do not call it with
  --     real data here (it may require geospatial arguments), just confirm the
  --     routine is catalogued.
  if not exists (
    select 1 from information_schema.routines
     where routine_schema = 'public'
       and routine_name = 'people_on_the_map'
  ) then
    raise exception 'FAIL 1b: people_on_the_map() function does not exist';
  end if;
  v_pass := v_pass + 1;
  v_log := v_log || E'\n  PASS 1b people_on_the_map() function exists';

  -- 1c. people_on_the_map must NOT expose raw location — verify it does not
  --     return a column named 'location' by inspecting pg_proc return type.
  --     (A function that returns location defeats the column restriction.)
  if exists (
    select 1
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      left join pg_type rt on rt.oid = p.prorettype
     where n.nspname = 'public'
       and p.proname = 'people_on_the_map'
       and (rt.typname = 'users'  -- returning the full row would leak location
            or exists (
              select 1 from information_schema.routine_columns rc
               where rc.specific_schema = 'public'
                 and rc.specific_name like 'people_on_the_map%'
                 and rc.column_name = 'location'
            ))
  ) then
    raise exception 'FAIL 1c: people_on_the_map() exposes raw location column';
  end if;
  v_pass := v_pass + 1;
  v_log := v_log || E'\n  PASS 1c people_on_the_map() does not expose raw location';

  -- =========================================================================
  -- 2. CONTENT MODERATION
  -- =========================================================================

  -- 2a. moderation_terms must NOT be readable by authenticated or anon.
  reset role;
  if exists (
    select 1 from information_schema.role_table_grants
     where table_schema = 'public'
       and table_name = 'moderation_terms'
       and grantee in ('anon', 'authenticated')
       and privilege_type = 'SELECT'
  ) then
    raise exception 'FAIL 2a: anon/authenticated can SELECT moderation_terms — wordlist must be hidden';
  end if;
  v_pass := v_pass + 1;
  v_log := v_log || E'\n  PASS 2a moderation_terms not readable by client roles';

  -- 2b. moderation_terms must not be writable either.
  if exists (
    select 1 from information_schema.role_table_grants
     where table_schema = 'public'
       and table_name = 'moderation_terms'
       and grantee in ('anon', 'authenticated')
       and privilege_type in ('INSERT', 'UPDATE', 'DELETE')
  ) then
    raise exception 'FAIL 2b: anon/authenticated can write moderation_terms';
  end if;
  v_pass := v_pass + 1;
  v_log := v_log || E'\n  PASS 2b moderation_terms not writable by client roles';

  -- 2c. safety_flags table must exist.
  if not exists (
    select 1 from information_schema.tables
     where table_schema = 'public'
       and table_name = 'safety_flags'
  ) then
    raise exception 'FAIL 2c: safety_flags table does not exist';
  end if;
  v_pass := v_pass + 1;
  v_log := v_log || E'\n  PASS 2c safety_flags table exists';

  -- =========================================================================
  -- 3. COMMUNITY CHAT RLS
  -- =========================================================================

  -- 3a. community_messages must have RLS enabled.
  if not exists (
    select 1 from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relname = 'community_messages'
      and c.relrowsecurity = true
  ) then
    raise exception 'FAIL 3a: community_messages does not have RLS enabled';
  end if;
  v_pass := v_pass + 1;
  v_log := v_log || E'\n  PASS 3a community_messages has RLS enabled';

  -- 3b. A user can only read messages from communities they belong to.
  --     Seed a community, add only v_me, insert a message, then verify v_other
  --     cannot see it.
  set local role service_role;
  declare
    v_community uuid;
    v_msg_id    uuid;
    v_count     int;
  begin
    -- Create a community and add v_me as a member (not v_other).
    insert into communities (name) values ('ZZ Audit Community')
      returning id into v_community;
    insert into community_members (community_id, user_id)
      values (v_community, v_me);
    insert into community_messages (community_id, sender_id, body)
      values (v_community, v_me, 'audit test message')
      returning id into v_msg_id;

    -- Switch to v_other (non-member) and try to read the message.
    set local role authenticated;
    perform set_config('request.jwt.claims',
      json_build_object('sub', v_auth2::text, 'role', 'authenticated')::text, true);

    select count(*) into v_count
      from community_messages
     where id = v_msg_id;
    if v_count <> 0 then
      raise exception 'FAIL 3b: non-member read % community message(s), expected 0', v_count;
    end if;
  end;
  v_pass := v_pass + 1;
  v_log := v_log || E'\n  PASS 3b non-member cannot read community messages';

  -- 3c. The actual member CAN read their community's messages.
  set local role authenticated;
  perform set_config('request.jwt.claims',
    json_build_object('sub', v_auth::text, 'role', 'authenticated')::text, true);
  declare
    v_count int;
  begin
    select count(*) into v_count
      from community_messages
     where body = 'audit test message';
    if v_count < 1 then
      raise exception 'FAIL 3c: member cannot read their own community messages';
    end if;
  end;
  v_pass := v_pass + 1;
  v_log := v_log || E'\n  PASS 3c member can read their own community messages';

  -- =========================================================================
  -- 4. MODULE VISIBILITY GATE
  -- =========================================================================

  -- 4a. app_modules must be readable by authenticated users.
  reset role;
  if not exists (
    select 1 from information_schema.role_table_grants
     where table_schema = 'public'
       and table_name = 'app_modules'
       and grantee = 'authenticated'
       and privilege_type = 'SELECT'
  ) then
    raise exception 'FAIL 4a: authenticated cannot SELECT app_modules';
  end if;
  v_pass := v_pass + 1;
  v_log := v_log || E'\n  PASS 4a app_modules readable by authenticated';

  -- 4b. app_modules must NOT be writable by authenticated users.
  if exists (
    select 1 from information_schema.role_table_grants
     where table_schema = 'public'
       and table_name = 'app_modules'
       and grantee in ('anon', 'authenticated')
       and privilege_type in ('INSERT', 'UPDATE', 'DELETE')
  ) then
    raise exception 'FAIL 4b: anon/authenticated can write app_modules — should be read-only';
  end if;
  v_pass := v_pass + 1;
  v_log := v_log || E'\n  PASS 4b app_modules not writable by client roles';

  -- 4c. my_modules() function must exist and return only released modules.
  if not exists (
    select 1 from information_schema.routines
     where routine_schema = 'public'
       and routine_name = 'my_modules'
  ) then
    raise exception 'FAIL 4c: my_modules() function does not exist';
  end if;

  -- Seed a released and an unreleased module, then verify my_modules filters.
  set local role service_role;
  declare
    v_released_id  uuid;
    v_draft_id     uuid;
    v_seen_draft   boolean := false;
  begin
    insert into app_modules (name, slug, released)
      values ('ZZ Released Mod', 'zz-released', true)
      returning id into v_released_id;
    insert into app_modules (name, slug, released)
      values ('ZZ Draft Mod', 'zz-draft', false)
      returning id into v_draft_id;

    set local role authenticated;
    perform set_config('request.jwt.claims',
      json_build_object('sub', v_auth::text, 'role', 'authenticated')::text, true);

    -- my_modules() should include the released module and exclude the draft.
    if exists (
      select 1 from my_modules() m where m.slug = 'zz-draft'
    ) then
      raise exception 'FAIL 4c: my_modules() returned an unreleased module';
    end if;
    if not exists (
      select 1 from my_modules() m where m.slug = 'zz-released'
    ) then
      raise exception 'FAIL 4c: my_modules() omitted a released module';
    end if;
  end;
  v_pass := v_pass + 1;
  v_log := v_log || E'\n  PASS 4c my_modules() returns only released modules';

  -- =========================================================================
  -- 5. BAN / SUSPENSION ENFORCEMENT
  -- =========================================================================

  -- 5a. current_app_user() must raise for a banned user.
  set local role service_role;
  update users set status = 'banned' where id = v_me;

  set local role authenticated;
  perform set_config('request.jwt.claims',
    json_build_object('sub', v_auth::text, 'role', 'authenticated')::text, true);

  begin
    perform current_app_user();
    raise exception 'FAIL 5a: current_app_user() succeeded for a banned user';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL %' then raise; end if;
    -- Any other error means the function correctly refused the banned user.
  end;
  v_pass := v_pass + 1;
  v_log := v_log || E'\n  PASS 5a current_app_user() raises for a banned user';

  -- 5b. current_app_user() must raise for a suspended user.
  set local role service_role;
  update users set status = 'suspended' where id = v_me;

  set local role authenticated;
  perform set_config('request.jwt.claims',
    json_build_object('sub', v_auth::text, 'role', 'authenticated')::text, true);

  begin
    perform current_app_user();
    raise exception 'FAIL 5b: current_app_user() succeeded for a suspended user';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL %' then raise; end if;
  end;
  v_pass := v_pass + 1;
  v_log := v_log || E'\n  PASS 5b current_app_user() raises for a suspended user';

  -- 5c. current_app_user() must succeed for an active user.
  set local role service_role;
  update users set status = 'active' where id = v_me;

  set local role authenticated;
  perform set_config('request.jwt.claims',
    json_build_object('sub', v_auth::text, 'role', 'authenticated')::text, true);

  begin
    perform current_app_user();
  exception when others then
    get stacked diagnostics v_err = message_text;
    raise exception 'FAIL 5c: current_app_user() raised for an active user: %', v_err;
  end;
  v_pass := v_pass + 1;
  v_log := v_log || E'\n  PASS 5c current_app_user() succeeds for an active user';

  -- Always abort: this discards all fixture data.
  raise exception 'ALL AUDIT CHECKS PASSED (% groups)%', v_pass, v_log;
end $$;
