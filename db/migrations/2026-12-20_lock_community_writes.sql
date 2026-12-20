-- Close direct writes to communities and their member lists.
--
-- Until now any signed-in account could insert its own row into
-- community_members, including for a closed community, and from then on read the
-- chat, its pictures and the member list. A moderator could insert an admin or
-- delete one. And anyone could insert a community marked official.
--
-- Joining, leaving, removing and creating already go through definer functions
-- (set_community_membership, request_community_membership, decide_join_request,
-- remove_community_member, create_community_with_owner). Only changing a
-- member's role writes the table directly, so only that column stays open, and
-- the row policy and role triggers still decide who may do it.

revoke insert, update, delete on public.community_members from anon, authenticated;
grant update (role) on public.community_members to authenticated;

revoke insert on public.communities from anon, authenticated;

-- An admin could demote an owner whenever there were two of them.
create or replace function public.community_members_guard_role()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_actor uuid := private.current_app_user();
  v_actor_role community_role;
begin
  if v_actor is null then return new; end if;

  select role into v_actor_role from community_members
  where community_id = new.community_id and user_id = v_actor;

  if tg_op = 'UPDATE' and old.role is distinct from new.role then
    if v_actor_role is distinct from 'owner' and v_actor_role is distinct from 'admin' then
      raise exception 'Only an admin can change what someone is in this community.'
        using errcode = 'insufficient_privilege';
    end if;
    if old.role = 'owner' and v_actor_role is distinct from 'owner' then
      raise exception 'Only an owner can change an owner.'
        using errcode = 'insufficient_privilege';
    end if;
  end if;

  return new;
end $function$;
