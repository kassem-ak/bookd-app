-- A report's "suspend" decision could soften a sanction already in place: it
-- turned a ban into a suspension, gave an open-ended suspension an end, and cut
-- a longer suspension short. Run after 2026-12-22_suspended_admin_check.sql.
--
-- admin_decide_report now follows the rule admin_decide_flag already has:
--   ban      sets banned and clears suspended_until.
--   suspend  never touches a banned account, keeps an open-ended suspension
--            open-ended, and only ever lengthens a running one.
--
-- Built from the live definition. Only the final update changed (and the
-- variable it used). Signature, error messages, search_path and grants are
-- unchanged.

CREATE OR REPLACE FUNCTION public.admin_decide_report(p_report uuid, p_actor uuid, p_decision report_decision, p_days integer DEFAULT NULL::integer)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
declare v_subject uuid;
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can decide a report';
    end if;
    if p_decision = 'suspend' and (p_days is null or p_days < 1 or p_days > 3650) then
        raise exception 'a suspension needs a length between 1 and 3650 days';
    end if;

    update reports set status = 'decided', decision = p_decision, decided_by = p_actor
    where id = p_report and status = 'open'
    returning subject_id into v_subject;
    if v_subject is null then
        raise exception 'that report is not open';
    end if;

    if p_decision = 'dismiss' then
        return;
    end if;
    if v_subject = p_actor then
        raise exception 'an admin cannot sanction their own account';
    end if;
    if exists (select 1 from users where id = v_subject and is_admin and deleted_at is null)
       and not exists (select 1 from users
                       where is_admin and id <> v_subject and active_admin(id)) then
        raise exception 'the last active admin cannot be sanctioned';
    end if;

    if p_decision = 'ban' then
        update users set account_state = 'banned', suspended_until = null
        where id = v_subject;
        return;
    end if;

    -- Never softens what is already there: a ban stays a ban, a suspension with
    -- no end keeps none, and a longer one is not cut short.
    update users set account_state = 'suspended',
           suspended_until = case
             when account_state = 'suspended' and suspended_until is null then null
             else greatest(suspended_until, now() + make_interval(days => p_days)) end
    where id = v_subject and account_state <> 'banned';
end;
$function$;
