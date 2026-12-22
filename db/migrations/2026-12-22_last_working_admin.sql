-- Two places still treated a suspended admin as one who can act.
-- Run after 2026-12-22_report_no_downgrade.sql.
--
-- 1. guard_last_admin only stopped the last admin account of any state from
--    losing admin rights or being deleted. A row change that leaves no admin
--    able to act (active_admin) is now refused too: clearing is_admin,
--    deleting, soft-deleting, banning, pausing or suspending the last working
--    admin. The old any-state checks and their messages are kept. Changes that
--    could reduce the admins take one advisory lock first, so two at once
--    cannot both pass.
-- 2. geo_allowed let any non-banned admin past the region block. It now asks
--    active_admin, so a suspended or paused admin is checked like everyone
--    else. current_app_user already refused suspended users, so this mostly
--    changes what geo_status reports.
--
-- Built from the live definitions. Signatures, search_path and grants are
-- unchanged.

CREATE OR REPLACE FUNCTION public.guard_last_admin()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
declare
  v_remaining int;
  v_was_working boolean;
  v_is_working boolean := false;
begin
  -- An admin who can act, read from the row itself: active_admin(id) would see
  -- the stored row, not NEW.
  v_was_working := old.is_admin and old.deleted_at is null
                   and (old.account_state = 'active'
                        or (old.account_state = 'suspended' and old.suspended_until <= now()));
  if tg_op = 'UPDATE' then
    v_is_working := new.is_admin and new.deleted_at is null
                    and (new.account_state = 'active'
                         or (new.account_state = 'suspended' and new.suspended_until <= now()));
  end if;

  -- Two transactions each taking away a different admin would each see the
  -- other admin still there and both commit. Any change that could reduce the
  -- admins waits for the others; under read committed the checks below then
  -- see what the earlier one committed.
  if (v_was_working and not coalesce(v_is_working, false))
     or (old.is_admin and (tg_op = 'DELETE' or new.is_admin is distinct from true
                           or new.deleted_at is not null)) then
    perform pg_advisory_xact_lock(hashtext('guard_last_admin'));
  end if;

  if v_was_working and not coalesce(v_is_working, false)
     and not exists (select 1 from users where is_admin and id <> old.id and active_admin(id)) then
    raise exception 'refusing to take away the last working platform administrator'
      using hint = 'Another admin must be able to act first.';
  end if;

  -- Only interested in an account ceasing to be a usable admin: either the flag
  -- is being cleared, or the account is being soft-deleted while still admin.
  if tg_op = 'UPDATE'
     and old.is_admin
     and (new.is_admin is distinct from true or new.deleted_at is not null)
  then
    select count(*) into v_remaining
      from users
     where is_admin
       and deleted_at is null
       and id <> old.id;

    if v_remaining = 0 then
      raise exception 'refusing to remove the last platform administrator'
        using hint = 'Grant admin to another live account first.';
    end if;
  end if;

  if tg_op = 'DELETE' then
    if old.is_admin then
      select count(*) into v_remaining
        from users
       where is_admin and deleted_at is null and id <> old.id;
      if v_remaining = 0 then
        raise exception 'refusing to delete the last platform administrator'
          using hint = 'Grant admin to another live account first.';
      end if;
    end if;
    -- Returning NEW here would be NULL, which cancels the delete in silence.
    return old;
  end if;

  return new;
end $function$;

CREATE OR REPLACE FUNCTION public.geo_allowed()
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
declare v_mode geo_mode; v_unknown boolean; v_country text; v_listed boolean;
begin
    select mode, unknown_allowed into v_mode, v_unknown from geo_policy where id;
    if v_mode is null or v_mode = 'off' then
        return true;
    end if;

    -- Checked against users directly rather than through is_platform_admin(),
    -- which routes through current_app_user() -- the very function this one is
    -- called from. That would recurse. Only an admin who can act skips the check.
    if exists (select 1 from users where auth_id = auth.uid() and active_admin(id)) then
        return true;
    end if;

    v_country := request_country();
    if v_country is null then
        return v_unknown;
    end if;

    select listed into v_listed from geo_countries where code = v_country;

    return case v_mode
        when 'allow_list' then coalesce(v_listed, false)
        when 'block_list' then not coalesce(v_listed, false)
        else true
    end;
end;
$function$;
