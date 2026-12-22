-- A suspended admin could still use every admin function: each one checked the
-- actor inline with `account_state <> 'banned'`, which a suspension passes.
-- Run after 2026-12-21_review_followups.sql.
--
-- 1. active_admin(uuid) becomes the one check for "may this admin act": an admin
--    who is not deleted and is active, or whose suspension has run out. A
--    suspension with no end (suspended_until null) never runs out. 'paused' does
--    not pass either.
-- 2. Every function below that checked its actor inline now calls
--    active_admin(p_actor). The ones that already called it (the payments and
--    wallet functions, admin_propose_dev_admin) pick the change up unedited.
-- 3. Checks about other people keep their old meaning, written inline where they
--    used to go through active_admin: the recipient in admin_give, the rule
--    owner in run_auto_transfers. Share holders, the new developer admin and
--    royalty holders were inline already and are untouched.
-- 4. admin_reinstate_user refuses an admin reinstating themselves.
-- 5. The last-admin guard in admin_decide_flag / admin_decide_report counted
--    suspended admins as able to act. It now asks whether any admin other than
--    the subject can still act.
-- 6. active_admin is no longer executable by anon / authenticated: nothing on the
--    client, no policy and no view uses it, and it answered "is this id an
--    admin" to anyone.
--
-- Built from the live definitions (pg_get_functiondef). Only the actor check,
-- the guard and the two inline checks changed. Signatures, error messages,
-- search_path and grants are unchanged. `create or replace` keeps the grants.

CREATE OR REPLACE FUNCTION public.active_admin(p_actor uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
    select exists (select 1 from users where id = p_actor and is_admin and deleted_at is null
                     and (account_state = 'active'
                          or (account_state = 'suspended' and suspended_until <= now())));
$function$;

revoke execute on function public.active_admin(uuid) from public, anon, authenticated;
grant execute on function public.active_admin(uuid) to service_role;

CREATE OR REPLACE FUNCTION public.admin_decide_community_request(p_request uuid, p_actor uuid, p_status text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
declare v_community uuid;
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can decide a community request';
    end if;
    if p_status not in ('approved', 'rejected') then
        raise exception 'a request is either approved or rejected';
    end if;

    update community_official_requests
    set status = p_status::request_status, reviewed_by = p_actor
    where id = p_request and status = 'pending'
    returning community_id into v_community;
    if v_community is null then
        raise exception 'that request is not pending';
    end if;

    if p_status = 'approved' then
        update communities set official = true where id = v_community;
    end if;
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_decide_flag(p_flag uuid, p_actor uuid, p_verdict flag_verdict, p_days integer DEFAULT NULL::integer)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
declare v_subject uuid; v_type text;
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can decide a flag';
    end if;
    if p_verdict = 'suspended' and (p_days is null or p_days < 1 or p_days > 3650) then
        raise exception 'a suspension needs a length between 1 and 3650 days';
    end if;

    update safety_flags set verdict = p_verdict, decided_by = p_actor
    where id = p_flag and verdict is null
    returning subject_id, subject_type into v_subject, v_type;
    if v_subject is null then
        raise exception 'that flag has already been decided';
    end if;

    if not exists (select 1 from users where id = v_subject) then
        return;
    end if;
    if p_verdict = 'reinstated' then
        update users set account_state = 'active', suspended_until = null
        where id = v_subject and account_state = 'suspended';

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

    -- Never softens what is already there: a ban stays a ban, a suspension with
    -- no end keeps none, and a longer one is not cut short.
    update users set account_state = 'suspended',
           suspended_until = case
             when account_state = 'suspended' and suspended_until is null then null
             else greatest(suspended_until, now() + make_interval(days => p_days)) end
    where id = v_subject and account_state <> 'banned';
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_decide_proposal(p_actor uuid, p_proposal uuid, p_approve boolean, p_note text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
declare v_p record;
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can decide a proposal';
    end if;
    select * into v_p from proposals where id = p_proposal;
    if v_p.id is null then
        raise exception 'no such proposal';
    end if;
    if v_p.state <> 'pending' then
        raise exception 'that proposal was already %', v_p.state;
    end if;
    if not (p_actor = any (v_p.voters)) then
        raise exception 'only a shareholder named on the proposal can decide it';
    end if;

    insert into proposal_decisions (proposal_id, admin_id, approved, note)
    values (p_proposal, p_actor, p_approve, nullif(btrim(coalesce(p_note, '')), ''))
    on conflict (proposal_id, admin_id) do update
        set approved = excluded.approved, note = excluded.note, decided_at = now();

    if not p_approve then
        -- One no is enough.
        update proposals set state = 'rejected', decided_at = now() where id = p_proposal;
        insert into accounting_history (title, detail, meta, actor_id)
        values (initcap(v_p.kind::text) || ' proposal rejected', v_p.summary,
                coalesce(nullif(btrim(coalesce(p_note, '')), ''), 'No reason given'), p_actor);
        return;
    end if;

    insert into accounting_history (title, detail, meta, actor_id)
    values (initcap(v_p.kind::text) || ' proposal approved by one shareholder', v_p.summary,
            coalesce(nullif(btrim(coalesce(p_note, '')), ''), ''), p_actor);
    perform settle_proposal(p_proposal);
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_decide_report(p_report uuid, p_actor uuid, p_decision report_decision, p_days integer DEFAULT NULL::integer)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
declare v_subject uuid; v_until timestamptz;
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

    v_until := case when p_decision = 'suspend' then now() + make_interval(days => p_days) end;
    update users
    set account_state = (case p_decision when 'ban' then 'banned' else 'suspended' end)::account_status,
        suspended_until = v_until
    where id = v_subject;
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_decide_sport_request(p_request uuid, p_actor uuid, p_status text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
declare v_request sport_requests;
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can decide a request';
    end if;
    if p_status not in ('approved', 'rejected') then
        raise exception 'a request is either approved or rejected';
    end if;

    update sport_requests set status = p_status::request_status, reviewed_by = p_actor
    where id = p_request and status = 'pending'
    returning * into v_request;
    if v_request.id is null then
        raise exception 'that request is not pending';
    end if;

    if p_status = 'approved' then
        if exists (select 1 from sports where lower(name) = lower(btrim(v_request.name))) then
            update sports set approved = true where lower(name) = lower(btrim(v_request.name));
        else
            insert into sports (name, kind, approved)
            values (btrim(v_request.name), v_request.kind, true);
        end if;
    end if;
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_delete_plan(p_plan uuid, p_actor uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
declare v_subscribers bigint;
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can delete a package';
    end if;
    select count(*) into v_subscribers from subscriptions where plan_id = p_plan and cancelled_at is null;
    if v_subscribers > 0 then
        raise exception 'in use by % subscriber(s); switch it off instead', v_subscribers;
    end if;
    delete from subscription_plans where id = p_plan;
    if not found then
        raise exception 'no such package';
    end if;
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_delete_sport(p_sport uuid, p_actor uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
declare v_used bigint;
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can delete a sport';
    end if;

    select (select count(*) from coach_profiles c where c.sport_id = p_sport)
         + (select count(*) from partner_profiles p where p.sport_id = p_sport)
      into v_used;
    if v_used > 0 then
        raise exception 'in use by % profile(s); hide it instead', v_used;
    end if;

    delete from sports where id = p_sport;
    if not found then
        raise exception 'no such entry';
    end if;
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_duplicate_plan(p_plan uuid, p_actor uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
declare v_id uuid; v_name text; v_copy text; v_n integer := 1;
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can duplicate a package';
    end if;

    select name into v_name from subscription_plans where id = p_plan;
    if v_name is null then
        raise exception 'no such package';
    end if;

    -- Names are unique, so the copy takes the first free "(copy N)".
    loop
        v_copy := left(v_name, 50) || ' (copy ' || v_n || ')';
        exit when not exists (select 1 from subscription_plans where lower(name) = lower(v_copy));
        v_n := v_n + 1;
        if v_n > 99 then
            raise exception 'too many copies of %', v_name;
        end if;
    end loop;

    -- The copy arrives switched off. A duplicate is a starting point for edits,
    -- and one that went on sale the moment it was made would be a mistake that
    -- charges people.
    insert into subscription_plans (name, price_cents, audience, starts_on, ends_on, active, created_by)
    select v_copy, price_cents, audience, starts_on, ends_on, false, p_actor
    from subscription_plans where id = p_plan
    returning id into v_id;

    insert into plan_feature_grants (plan_id, feature_key)
    select v_id, feature_key from plan_feature_grants where plan_id = p_plan;

    return v_id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_end_expense(p_actor uuid, p_id uuid, p_ends_on date)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
declare v_old record;
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can end a running cost';
    end if;
    select * into v_old from expenses where id = p_id and deleted_at is null;
    if v_old.id is null then
        raise exception 'no such running cost';
    end if;
    if p_ends_on is null or p_ends_on < v_old.starts_on then
        raise exception 'a cost cannot end before it starts';
    end if;

    update expenses set ends_on = p_ends_on, updated_at = now(), updated_by = p_actor where id = p_id;
    insert into accounting_history (title, detail, meta, actor_id)
    values ('Running cost ended', v_old.label || ' · last day ' || p_ends_on,
            case when p_ends_on < current_date then 'Backdated' else '' end, p_actor);
end;
$function$;

-- The recipient check is about someone else, so it keeps the meaning it had
-- before active_admin was tightened.
CREATE OR REPLACE FUNCTION public.admin_give(p_actor uuid, p_to uuid, p_cents bigint, p_note text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
declare v_id uuid; v_available bigint; v_to_name text; v_from_name text;
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can give from a wallet';
    end if;
    if p_cents is null or p_cents <= 0 then
        raise exception 'a gift is more than zero';
    end if;
    if p_to = p_actor then
        raise exception 'you cannot give to yourself';
    end if;
    if not exists (select 1 from shareholders_on(current_date) where admin_id = p_to)
       or not exists (select 1 from users where id = p_to and is_admin and deleted_at is null
                        and account_state <> 'banned') then
        raise exception 'you can only give to a current shareholder';
    end if;
    perform pg_advisory_xact_lock(hashtext('wallet:' || p_actor));
    v_available := wallet_available(p_actor);
    if p_cents > v_available then
        raise exception 'only % is available to give', money_text(greatest(0, v_available));
    end if;
    select name into v_to_name from users where id = p_to;
    select name into v_from_name from users where id = p_actor;
    insert into shareholder_gifts (from_admin, to_admin, amount_cents, note)
    values (p_actor, p_to, p_cents, nullif(btrim(coalesce(p_note, '')), '')) returning id into v_id;
    perform private.ensure_account('shareholder:' || p_actor, 'equity', p_actor);
    perform private.ensure_account('shareholder:' || p_to, 'equity', p_to);
    perform private.post_entry('gift', 'gift:' || v_id, 'gift', v_id, jsonb_build_array(
        jsonb_build_object('account', 'shareholder:' || p_actor, 'amount', p_cents),
        jsonb_build_object('account', 'shareholder:' || p_to, 'amount', -p_cents)));
    insert into accounting_history (title, detail, meta, actor_id)
    values ('Balance given to another shareholder', money_text(p_cents) || ' from ' || coalesce(v_from_name, '') || ' to ' || coalesce(v_to_name, ''),
            coalesce(nullif(btrim(coalesce(p_note, '')), ''), ''), p_actor);
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_propose_shares(p_actor uuid, p_shares jsonb, p_effective_from date)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
declare
    v_key text; v_val text; v_bps integer; v_sum integer := 0; v_holders integer := 0;
    v_voters uuid[]; v_summary text; v_id uuid; v_dev boolean;
begin
    select is_dev_admin into v_dev from users
    where id = p_actor and active_admin(p_actor);
    if v_dev is null then
        raise exception 'only an active admin can propose a share split';
    end if;
    if p_effective_from is null or p_effective_from < current_date then
        raise exception 'a share split starts today or later, never in the past';
    end if;
    if p_shares is null or jsonb_typeof(p_shares) <> 'object' or p_shares = '{}'::jsonb then
        raise exception 'a share split names at least one holder';
    end if;

    for v_key, v_val in select key, value from jsonb_each_text(p_shares) loop
        if v_val !~ '^[0-9]+$' then
            raise exception 'a share is whole basis points, 0 to 10000';
        end if;
        v_bps := v_val::integer;
        if v_bps < 0 or v_bps > 10000 then
            raise exception 'a share is between 0 and 100 percent';
        end if;
        if not exists (select 1 from users where id = v_key::uuid and is_admin and deleted_at is null
                         and account_state <> 'banned') then
            raise exception 'shares can only be held by an active admin';
        end if;
        v_sum := v_sum + v_bps;
        if v_bps > 0 then v_holders := v_holders + 1; end if;
    end loop;
    if v_sum <> 10000 then
        raise exception 'shares must total exactly 100 percent, got %', pct_text(v_sum);
    end if;
    if v_holders = 0 then
        raise exception 'a share split names at least one holder';
    end if;

    select string_agg(coalesce(u.name, 'Unnamed') || ' ' || pct_text(s.value::integer), ' · ' order by s.value::integer desc, u.name)
      into v_summary
      from jsonb_each_text(p_shares) s join users u on u.id = s.key::uuid
     where s.value::integer > 0;
    v_summary := v_summary || ' from ' || p_effective_from;

    select coalesce(array_agg(admin_id), '{}') into v_voters from shareholders_on(current_date);

    if cardinality(v_voters) = 0 then
        -- There is no one to approve yet. The first split is the developer
        -- admin's alone to set, and the record says so.
        if not v_dev then
            raise exception 'until a first split exists, only the developer admin can set one';
        end if;
        insert into proposals (kind, summary, payload, effective_from, voters, state, proposed_by, decided_at)
        values ('shares', v_summary, jsonb_build_object('shares', p_shares), p_effective_from, '{}', 'approved', p_actor, now())
        returning id into v_id;
        insert into accounting_history (title, detail, meta, actor_id)
        values ('First share split set', v_summary, 'Set by the developer admin: there were no shareholders to approve it', p_actor);
        perform apply_shares_proposal(v_id);
        return;
    end if;

    insert into proposals (kind, summary, payload, effective_from, voters, proposed_by)
    values ('shares', v_summary, jsonb_build_object('shares', p_shares), p_effective_from, v_voters, p_actor)
    returning id into v_id;
    insert into accounting_history (title, detail, meta, actor_id)
    values ('Share split proposed', v_summary, 'Needs every shareholder''s approval', p_actor);

    -- Raising it is saying yes to it.
    if p_actor = any (v_voters) then
        insert into proposal_decisions (proposal_id, admin_id, approved) values (v_id, p_actor, true);
        perform settle_proposal(v_id);
    end if;
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_purge_guests(p_actor uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
declare v_deleted integer;
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can purge guest accounts';
    end if;

    with doomed as (select id from purgeable_guest_ids() as id)
    delete from auth.users a
    using users u
    where u.auth_id = a.id and u.id in (select id from doomed);
    get diagnostics v_deleted = row_count;

    return v_deleted;
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_record_payout(p_admin uuid, p_actor uuid, p_amount_cents integer, p_period date)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can record a payout';
    end if;
    if p_amount_cents is null or p_amount_cents <= 0 then
        raise exception 'a payout must be a positive amount';
    end if;
    if p_period is null then
        raise exception 'a payout needs a period';
    end if;

    insert into payouts (admin_id, amount_cents, period, distributed_at)
    values (p_admin, p_amount_cents, p_period, now());
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_reinstate_user(p_user uuid, p_actor uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can reinstate an account';
    end if;
    if p_user = p_actor then
        raise exception 'an admin cannot reinstate their own account';
    end if;
    update users set account_state = 'active', suspended_until = null
    where id = p_user and deleted_at is null and account_state in ('banned', 'suspended');
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_rename_sport(p_sport uuid, p_actor uuid, p_name text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
declare v_name text := btrim(p_name);
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can rename a sport';
    end if;
    if v_name = '' or length(v_name) > 60 then
        raise exception 'a name must be between 1 and 60 characters';
    end if;
    -- A member who already picked this sport keeps the same row, so a rename
    -- is a relabelling of an existing choice rather than a new one.
    if exists (select 1 from sports where lower(name) = lower(v_name) and id <> p_sport) then
        raise exception 'there is already an entry called %', v_name;
    end if;

    update sports set name = v_name where id = p_sport;
    if not found then
        raise exception 'no such entry';
    end if;
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_save_ai_agent(p_actor uuid, p_engine text, p_base_url text, p_model text, p_api_key text, p_effort text, p_answers_admin boolean, p_moderates_content boolean, p_moderation_action text, p_suggests_sports boolean, p_admin_prompt text, p_moderation_prompt text, p_suggestion_prompt text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
    -- AiEngine::DEFAULT_BASE in the console, value for value. A null base_url
    -- means one of these, so naming it outright is not a move and leaving it
    -- null through an engine change is one.
    c_default constant jsonb := '{
        "anthropic": "https://api.anthropic.com",
        "openai": "https://api.openai.com/v1"
    }';
    v_stored public.ai_agent_config;
begin
    if not public.active_admin(p_actor) then
        raise exception 'not an active admin';
    end if;

    select * into v_stored from public.ai_agent_config where id for update;

    if nullif(btrim(p_api_key), '') is null
       and nullif(btrim(v_stored.api_key), '') is not null
       and coalesce(nullif(rtrim(btrim(p_base_url), '/'), ''), c_default ->> p_engine)
           is distinct from
           coalesce(nullif(rtrim(btrim(v_stored.base_url), '/'), ''), c_default ->> v_stored.engine)
    then
        raise exception 'this save changes where Gwin sends its key, so it needs the key for the new endpoint';
    end if;

    update public.ai_agent_config set
        engine = p_engine,
        base_url = nullif(btrim(p_base_url), ''),
        model = p_model,
        -- Blank keeps the stored key, which the check above has just made safe.
        api_key = coalesce(nullif(btrim(p_api_key), ''), api_key),
        effort = p_effort,
        answers_admin = p_answers_admin,
        moderates_content = p_moderates_content,
        moderation_action = p_moderation_action,
        suggests_sports = p_suggests_sports,
        admin_prompt = nullif(btrim(p_admin_prompt), ''),
        moderation_prompt = nullif(btrim(p_moderation_prompt), ''),
        suggestion_prompt = nullif(btrim(p_suggestion_prompt), ''),
        updated_at = now(), updated_by = p_actor
    where id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_save_ai_agent(p_actor uuid, p_model text, p_effort text, p_answers_admin boolean, p_moderates_content boolean, p_moderation_action text, p_suggests_sports boolean, p_admin_prompt text, p_moderation_prompt text, p_suggestion_prompt text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
    if not public.active_admin(p_actor) then
        raise exception 'not an active admin';
    end if;

    update public.ai_agent_config set
        model = p_model, effort = p_effort,
        answers_admin = p_answers_admin,
        moderates_content = p_moderates_content,
        moderation_action = p_moderation_action,
        suggests_sports = p_suggests_sports,
        admin_prompt = nullif(btrim(p_admin_prompt), ''),
        moderation_prompt = nullif(btrim(p_moderation_prompt), ''),
        suggestion_prompt = nullif(btrim(p_suggestion_prompt), ''),
        updated_at = now(), updated_by = p_actor
    where id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_save_expense(p_actor uuid, p_label text, p_category text, p_amount_cents integer, p_recurrence text, p_starts_on date, p_ends_on date DEFAULT NULL::date, p_id uuid DEFAULT NULL::uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
declare v_old record; v_label text := btrim(p_label);
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can change running costs';
    end if;
    if v_label is null or v_label = '' then
        raise exception 'a cost needs a label';
    end if;
    if p_amount_cents is null or p_amount_cents <= 0 then
        raise exception 'a cost must be a positive amount';
    end if;
    if p_recurrence not in ('one_time', 'daily', 'weekly', 'monthly', 'yearly') then
        raise exception 'unknown period';
    end if;
    if p_starts_on is null then
        raise exception 'a cost needs a start date';
    end if;
    if p_ends_on is not null and p_ends_on < p_starts_on then
        raise exception 'a cost cannot end before it starts';
    end if;

    if p_id is null then
        insert into expenses (label, category, amount_cents, recurrence, starts_on, ends_on, created_by, updated_by)
        values (v_label, btrim(coalesce(nullif(p_category, ''), 'general')), p_amount_cents,
                p_recurrence::recurrence, p_starts_on, p_ends_on, p_actor, p_actor);
        insert into accounting_history (title, detail, meta, actor_id)
        values ('Running cost added',
                v_label || ' · ' || to_char(p_amount_cents / 100.0, 'FM999,999,990.00') || ' ' || p_recurrence,
                'From ' || p_starts_on || coalesce(' to ' || p_ends_on, ''), p_actor);
    else
        select * into v_old from expenses where id = p_id and deleted_at is null;
        if v_old.id is null then
            raise exception 'no such running cost';
        end if;
        update expenses
        set label = v_label, category = btrim(coalesce(nullif(p_category, ''), 'general')),
            amount_cents = p_amount_cents, recurrence = p_recurrence::recurrence,
            starts_on = p_starts_on, ends_on = p_ends_on, updated_at = now(), updated_by = p_actor
        where id = p_id;
        insert into accounting_history (title, detail, meta, actor_id)
        values ('Running cost changed',
                case when v_old.label <> v_label then v_old.label || ' → ' else '' end
                    || v_label || ' · ' || to_char(p_amount_cents / 100.0, 'FM999,999,990.00') || ' ' || p_recurrence,
                'Was ' || to_char(v_old.amount_cents / 100.0, 'FM999,999,990.00') || ' ' || v_old.recurrence
                    || case when v_old.starts_on <> p_starts_on or v_old.ends_on is distinct from p_ends_on
                            then ', ' || v_old.starts_on || ' to ' || coalesce(v_old.ends_on::text, 'no end') else '' end,
                p_actor);
    end if;
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_save_loyalty_reward(p_actor uuid, p_label text, p_points integer, p_id uuid DEFAULT NULL::uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can change loyalty rewards';
    end if;
    if p_points is null or p_points < 0 then
        raise exception 'a reward cannot cost negative points';
    end if;
    if p_label is null or btrim(p_label) = '' then
        raise exception 'a reward needs a label';
    end if;

    if p_id is null then
        insert into loyalty_rewards (label, point_cost) values (btrim(p_label), p_points);
    else
        update loyalty_rewards set label = btrim(p_label), point_cost = p_points where id = p_id;
    end if;
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_save_plan(p_actor uuid, p_name text, p_price_cents integer, p_audience text, p_starts_on date, p_ends_on date, p_features text[], p_id uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
declare v_id uuid; v_name text := btrim(p_name); v_unknown text;
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can change a package';
    end if;
    if v_name = '' or length(v_name) > 60 then
        raise exception 'a package needs a name of 1 to 60 characters';
    end if;
    if p_price_cents < 0 then
        raise exception 'a price cannot be negative';
    end if;
    if p_ends_on is not null and p_ends_on < p_starts_on then
        raise exception 'the end date is before the start date';
    end if;

    -- An unknown key would save as a grant that never matches anything, so it
    -- is refused here rather than discovered when a member cannot open a screen.
    select g into v_unknown from unnest(coalesce(p_features, '{}')) g
    where g not in (select key from plan_features) limit 1;
    if v_unknown is not null then
        raise exception 'no such feature: %', v_unknown;
    end if;

    if p_id is null then
        insert into subscription_plans (name, price_cents, audience, starts_on, ends_on, created_by)
        values (v_name, p_price_cents, p_audience::plan_audience, p_starts_on, p_ends_on, p_actor)
        returning id into v_id;
    else
        update subscription_plans
        set name = v_name, price_cents = p_price_cents, audience = p_audience::plan_audience,
            starts_on = p_starts_on, ends_on = p_ends_on
        where id = p_id
        returning id into v_id;
        if v_id is null then
            raise exception 'no such package';
        end if;
    end if;

    -- The grant list is replaced wholesale: it is the package's definition, and
    -- a partial update would leave a door open that the form said was shut.
    delete from plan_feature_grants where plan_id = v_id;
    insert into plan_feature_grants (plan_id, feature_key)
    select v_id, g from unnest(coalesce(p_features, '{}')) g;

    return v_id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_save_promo(p_actor uuid, p_code text, p_pct integer, p_audience text, p_id uuid DEFAULT NULL::uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can change promotions';
    end if;
    if p_pct is null or p_pct < 1 or p_pct > 100 then
        raise exception 'a promotion is between 1 and 100 percent';
    end if;
    if p_code is null or btrim(p_code) = '' then
        raise exception 'a promotion needs a code';
    end if;

    if p_id is null then
        insert into platform_promos (code, pct, audience, created_by)
        values (upper(btrim(p_code)), p_pct, p_audience::promo_audience, p_actor);
    else
        update platform_promos
        set code = upper(btrim(p_code)), pct = p_pct, audience = p_audience::promo_audience
        where id = p_id;
    end if;
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_set_community_official(p_community uuid, p_actor uuid, p_official boolean)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can change official status';
    end if;
    update communities set official = p_official where id = p_community;
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_set_geo_country(p_actor uuid, p_code text, p_listed boolean)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
declare v_code text;
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can change the country list';
    end if;
    v_code := upper(btrim(coalesce(p_code, '')));
    if v_code !~ '^[A-Z]{2}$' then
        raise exception 'a country is a two-letter ISO code';
    end if;

    if p_listed then
        insert into geo_countries (code, listed, added_by) values (v_code, true, p_actor)
        on conflict (code) do update set listed = true, added_by = p_actor;
    else
        delete from geo_countries where code = v_code;
    end if;
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_set_geo_policy(p_actor uuid, p_mode text, p_unknown boolean)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can change the geo policy';
    end if;
    if p_mode not in ('off', 'allow_list', 'block_list') then
        raise exception 'unknown geo mode';
    end if;

    update geo_policy
    set mode = p_mode::geo_mode, unknown_allowed = coalesce(p_unknown, true),
        updated_at = now(), updated_by = p_actor
    where id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_set_loyalty_points(p_source text, p_actor uuid, p_points integer)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can change loyalty earning';
    end if;
    if p_points is null or p_points < 0 or p_points > 100000 then
        raise exception 'points for a session are between 0 and 100000';
    end if;
    if not exists (select 1 from loyalty_earning_rules where source::text = p_source) then
        raise exception 'no such loyalty source';
    end if;

    update loyalty_earning_rules
    set points = p_points, updated_at = now(), updated_by = p_actor
    where source::text = p_source;
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_set_margin(p_key text, p_actor uuid, p_pct numeric)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can change the commission rate';
    end if;
    if p_pct is null or p_pct < 0 or p_pct > 100 then
        raise exception 'a commission rate is between 0 and 100 percent';
    end if;
    if not exists (select 1 from platform_margins where key::text = p_key) then
        raise exception 'no such commission rate';
    end if;

    update platform_margins set pct = p_pct where key::text = p_key;
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_set_partner(p_user uuid, p_actor uuid, p_partner boolean)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can change partner status';
    end if;
    if not exists (select 1 from users where id = p_user and deleted_at is null) then
        raise exception 'that account does not exist or has been deleted';
    end if;

    if p_partner then
        -- Idempotent: pressing it twice must not fail or duplicate.
        insert into partner_profiles (user_id) values (p_user)
        on conflict (user_id) do nothing;
    else
        -- Removing the profile withdraws them from Discover's Partners tab. The
        -- account and everything else it owns is untouched.
        delete from partner_profiles where user_id = p_user;
    end if;
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_set_plan_active(p_plan uuid, p_actor uuid, p_active boolean)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can change a package';
    end if;
    update subscription_plans set active = p_active where id = p_plan;
    if not found then
        raise exception 'no such package';
    end if;
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_set_plan_policy(p_actor uuid, p_enforced boolean)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can change the policy';
    end if;
    update plan_policy set enforced = p_enforced, updated_at = now(), updated_by = p_actor where id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_set_promo_active(p_id uuid, p_actor uuid, p_active boolean)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can change promotions';
    end if;
    update platform_promos set active = p_active where id = p_id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_set_share(p_admin uuid, p_actor uuid, p_pct numeric)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
declare v_other numeric;
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can set royalty shares';
    end if;
    if p_pct is null or p_pct < 0 or p_pct > 100 then
        raise exception 'a share is between 0 and 100 percent';
    end if;
    if not exists (select 1 from users where id = p_admin and is_admin and deleted_at is null) then
        raise exception 'royalty shares can only be held by an active admin';
    end if;

    select coalesce(sum(pct), 0) into v_other from admin_shares where admin_id <> p_admin;
    if v_other + p_pct > 100 then
        raise exception 'shares would total % percent; they cannot exceed 100', v_other + p_pct;
    end if;

    if p_pct = 0 then
        delete from admin_shares where admin_id = p_admin;
    else
        insert into admin_shares (admin_id, pct) values (p_admin, p_pct)
        on conflict (admin_id) do update set pct = excluded.pct;
    end if;
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_set_sport_visible(p_sport uuid, p_actor uuid, p_visible boolean)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
begin
    if not active_admin(p_actor) then
        raise exception 'only an active admin can hide or show a sport';
    end if;

    -- Hiding takes it out of what members can newly choose. It deliberately
    -- does not touch profiles that already reference it: that would silently
    -- rewrite people's own descriptions of themselves.
    update sports set approved = p_visible where id = p_sport;
    if not found then
        raise exception 'no such entry';
    end if;
end;
$function$;

CREATE OR REPLACE FUNCTION public.open_proposal(p_actor uuid, p_kind proposal_kind, p_summary text, p_payload jsonb, p_effective_from date, p_dev_only boolean, p_title text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
declare v_dev boolean; v_voters uuid[]; v_id uuid;
begin
    select is_dev_admin into v_dev from users
    where id = p_actor and active_admin(p_actor);
    if v_dev is null then
        raise exception 'only an active admin can raise a proposal';
    end if;
    if p_dev_only and not v_dev then
        raise exception 'only the developer admin can propose %', lower(p_title);
    end if;
    select coalesce(array_agg(admin_id), '{}') into v_voters from shareholders_on(current_date);
    if cardinality(v_voters) = 0 and not v_dev then
        raise exception 'until a first share split exists, only the developer admin can change this';
    end if;
    insert into proposals (kind, summary, payload, effective_from, voters, proposed_by)
    values (p_kind, p_summary, p_payload, p_effective_from, v_voters, p_actor)
    returning id into v_id;
    return v_id;
end;
$function$;

-- The rule owner is checked as before: whether a suspended shareholder's own
-- standing transfer keeps running is a separate decision from this change.
CREATE OR REPLACE FUNCTION public.run_auto_transfers()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'extensions'
AS $function$
declare r record; v_today date := beirut_day(now()); v_n integer := 0; v_cents bigint;
begin
    for r in select * from auto_transfer_rules where mode <> 'off' loop
        if not exists (select 1 from users where id = r.admin_id and is_admin and deleted_at is null
                         and account_state <> 'banned') then
            continue;
        end if;
        begin
            if r.mode = 'threshold' then
                v_cents := wallet_available(r.admin_id) - r.threshold_cents;
                if v_cents > 0 then
                    perform wallet_withdraw(r.admin_id, v_cents, 'auto');
                    update auto_transfer_rules set last_run_on = v_today where admin_id = r.admin_id;
                    v_n := v_n + 1;
                end if;
            elsif r.mode = 'monthly' and extract(day from v_today) = r.day_of_month
                  and (r.last_run_on is null or date_trunc('month', r.last_run_on) < date_trunc('month', v_today)) then
                v_cents := wallet_available(r.admin_id);
                if v_cents > 0 then
                    perform wallet_withdraw(r.admin_id, v_cents, 'auto');
                    v_n := v_n + 1;
                end if;
                update auto_transfer_rules set last_run_on = v_today where admin_id = r.admin_id;
            end if;
        exception when others then
            -- One wallet's refusal (the spending guard, a missing account) must
            -- not stop the others; it is left for the next run.
            insert into accounting_history (title, detail, meta, actor_id)
            values ('Automatic transfer skipped', sqlerrm, 'Tried again next hour', r.admin_id);
        end;
    end loop;
    return v_n;
end;
$function$;
