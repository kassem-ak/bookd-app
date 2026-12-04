-- Audit fixes: updated_at triggers, booking index, community membership return
-- 2026-12-03

-- 1. Add updated_at triggers to tables that have the column but no trigger.
--    Uses the existing set_updated_at() function from schema.sql.

do $$ begin
  -- coach_profiles
  if not exists (select 1 from pg_trigger where tgname = 'trg_coach_profiles_updated') then
    create trigger trg_coach_profiles_updated
      before update on coach_profiles
      for each row execute function set_updated_at();
  end if;

  -- communities
  if not exists (select 1 from pg_trigger where tgname = 'trg_communities_updated') then
    create trigger trg_communities_updated
      before update on communities
      for each row execute function set_updated_at();
  end if;

  -- bookings
  if not exists (select 1 from pg_trigger where tgname = 'trg_bookings_updated') then
    create trigger trg_bookings_updated
      before update on bookings
      for each row execute function set_updated_at();
  end if;

  -- packages
  if not exists (select 1 from pg_trigger where tgname = 'trg_packages_updated') then
    create trigger trg_packages_updated
      before update on packages
      for each row execute function set_updated_at();
  end if;
end $$;

-- 2. Add index on bookings.package_id for payment system joins.

create index concurrently if not exists idx_bookings_package_id
  on bookings (package_id)
  where package_id is not null;

-- 3. Fix set_community_membership: return null (not 'member') after a leave,
--    so the client can distinguish "left" from "is a member".

create or replace function set_community_membership(p_community text, p_join boolean)
returns community_role language plpgsql security definer set search_path = public as $$
declare v_user uuid := require_app_user(); v_comm uuid := resolve_community(p_community); v_role community_role; v_rows int;
begin
  if p_join then
    insert into community_members (community_id, user_id, role) values (v_comm, v_user, 'member') on conflict do nothing;
    get diagnostics v_rows = row_count;
    if v_rows > 0 then update communities set members_count = members_count + 1 where id = v_comm; end if;
  else
    delete from community_members where community_id = v_comm and user_id = v_user;
    get diagnostics v_rows = row_count;
    if v_rows > 0 then update communities set members_count = greatest(0, members_count - 1) where id = v_comm; end if;
  end if;
  select role into v_role from community_members where community_id = v_comm and user_id = v_user;
  -- Return null when the user is no longer a member, not a misleading 'member'.
  return v_role;
end $$;
