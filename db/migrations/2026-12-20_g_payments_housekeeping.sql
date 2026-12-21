-- Payments: failures somebody can see, a history that does not grow for ever,
-- and a promo code that comes back when the booking it was used on is refunded.

-- ---------------------------------------------------------------- tick failures

-- payments_tick runs every minute and caught every error as a warning, so cron
-- reported success whatever happened. One row per distinct failure: the same
-- one a minute later moves `last_at`.
create table if not exists public.payments_tick_failures (
  id       uuid primary key default gen_random_uuid(),
  step     text not null,
  ref      text not null default '',
  message  text not null,
  times    int not null default 1,
  first_at timestamptz not null default now(),
  last_at  timestamptz not null default now(),
  unique (step, ref, message)
);
alter table public.payments_tick_failures enable row level security;
revoke all on public.payments_tick_failures from anon, authenticated;
grant all on public.payments_tick_failures to service_role;

create or replace function private.log_tick_failure(p_step text, p_ref text, p_message text)
 returns void
 language sql
 security definer
 set search_path to 'public'
as $function$
  insert into payments_tick_failures (step, ref, message)
  values (p_step, coalesce(p_ref, ''), left(p_message, 500))
  on conflict (step, ref, message) do update
    set times = payments_tick_failures.times + 1, last_at = now();
$function$;
revoke all on function private.log_tick_failure(text, text, text) from public, anon, authenticated;

create or replace function private.payments_tick()
 returns void
 language plpgsql
 security definer
 set search_path to 'public', 'private', 'extensions'
as $function$
declare r record; v_url text; v_secret text;
begin
  for r in select id from payments where status = 'awaiting_payment' and expires_at <= now()
           for update skip locked loop
    begin
      perform private.fail_payment(r.id, 'expired');
    exception when others then
      perform private.log_tick_failure('expire payment', r.id::text, sqlerrm);
    end;
  end loop;

  for r in select p.id, p.subject_id from payments p join events e on e.id = p.subject_id
            where p.kind = 'event' and p.status = 'held' and e.starts_at < now() - interval '1 day'
              and not exists (select 1 from payment_releases rel where rel.payment_id = p.id) loop
    begin
      perform private.add_release(r.id, r.subject_id);
    exception when others then
      perform private.log_tick_failure('event release', r.id::text, sqlerrm);
    end;
  end loop;

  begin
    perform set_config('app.payments_internal', 'on', true);
    update court_reservations set status = 'completed'
     where status = 'confirmed' and ends_at <= now() - interval '1 hour';
    perform set_config('app.payments_internal', 'off', true);
  exception when others then
    perform set_config('app.payments_internal', 'off', true);
    perform private.log_tick_failure('court completion', null, sqlerrm);
  end;

  begin
    perform set_config('app.payments_internal', 'on', true);
    update venue_event_entries ve set status = 'completed'
      from venue_events e
     where e.id = ve.venue_event_id and ve.status = 'confirmed' and e.ends_on < current_date;
    perform set_config('app.payments_internal', 'off', true);
  exception when others then
    perform set_config('app.payments_internal', 'off', true);
    perform private.log_tick_failure('tournament completion', null, sqlerrm);
  end;

  begin
    perform private.release_due();
  exception when others then
    perform private.log_tick_failure('release due', null, sqlerrm);
  end;

  begin
    if exists (select 1 from payee_payouts where status = 'queued') or exists (select 1 from refunds where status = 'queued') then
      select decrypted_secret into v_url from vault.decrypted_secrets where name = 'payments_function_url';
      select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'payments_cron_secret';
      if v_url is not null and v_secret is not null then
        perform net.http_post(
          url := v_url,
          body := jsonb_build_object('action', 'run-queue'),
          headers := jsonb_build_object('Content-Type', 'application/json', 'x-payments-secret', v_secret));
      end if;
    end if;
  exception when others then
    perform private.log_tick_failure('queue call', null, sqlerrm);
  end;
end $function$;

-- release_due swallows its own per-row errors.
create or replace function private.release_due()
 returns integer
 language plpgsql
 security definer
 set search_path to 'public', 'private'
as $function$
declare r record; v_n int := 0; v_method uuid; v_share int; v_gross int; v_commission int;
begin
  for r in
    select rel.*, p.payee_id, p.price_cents, p.list_price_cents, p.rate_bps
      from payment_releases rel join payments p on p.id = rel.payment_id
     where rel.status = 'waiting' and rel.release_at <= now()
     for update of rel skip locked
  loop
    begin
      v_gross := case when r.price_cents > 0 then round(r.amount_cents::numeric * r.list_price_cents / r.price_cents)::int
                      else r.list_price_cents end;
      v_commission := case when v_gross = r.amount_cents then r.commission_cents
                           else round(v_gross * r.rate_bps / 10000.0)::int end;
      v_share := v_gross - v_commission;
      perform private.ensure_account('payee:' || r.payee_id, 'liability', r.payee_id);
      perform private.post_entry('release', 'release:' || r.id, 'payment_release', r.id, jsonb_build_array(
        jsonb_build_object('account', 'held',                 'amount', r.amount_cents),
        jsonb_build_object('account', 'payee:' || r.payee_id, 'amount', -v_share),
        jsonb_build_object('account', 'commission_revenue',   'amount', -v_commission),
        jsonb_build_object('account', 'promo_expense',        'amount', v_gross - r.amount_cents)));
      update payment_releases set status = 'released', released_at = now(), commission_cents = v_commission,
                                  payee_cents = v_share
       where id = r.id;

      if v_share > 0 then
        select id into v_method from payment_methods
         where user_id = r.payee_id and default_receive and removed_at is null;
        insert into payee_payouts (payee_id, release_id, method_id, amount_cents, status)
        values (r.payee_id, r.id, v_method, v_share, case when v_method is null then 'waiting_method' else 'queued' end);
      end if;

      perform private.close_if_settled(r.payment_id);
      v_n := v_n + 1;
    exception when others then
      perform private.log_tick_failure('release', r.id::text, sqlerrm);
    end;
  end loop;
  return v_n;
end $function$;

-- ---------------------------------------------------------------- cron history

-- About 1,500 rows a day, never removed.
select cron.schedule('trim-cron-history', '15 3 * * *',
  $$delete from cron.job_run_details where end_time < now() - interval '7 days'$$);

-- ---------------------------------------------------------------- promo codes

-- Everything on this payment went back to the member: nothing was released to
-- the coach. A code used on it was not used.
create or replace function private.payment_given_back(p_payment uuid)
 returns boolean
 language sql
 stable security definer
 set search_path to 'public'
as $function$
  select p.status = 'closed'
         and not exists (select 1 from payment_releases r where r.payment_id = p.id and r.status <> 'refunded')
    from payments p where p.id = p_payment;
$function$;
revoke all on function private.payment_given_back(uuid) from public, anon, authenticated;

create or replace function public.apply_promo_code(p_payment uuid, p_code text)
 returns table(price_cents integer, discount_cents integer, fee_cents integer, total_cents integer, promo_kind text)
 language plpgsql
 security definer
 set search_path to 'public', 'private'
as $function$
#variable_conflict use_column
declare
  v_me    uuid := require_app_user();
  v       payments;
  v_s     payment_settings;
  v_code  text := upper(btrim(coalesce(p_code, '')));
  v_kind  text; v_id uuid; v_pct int; v_aud promo_audience;
  v_orig  int; v_disc int; v_price int;
begin
  select * into v from payments p where p.id = p_payment for update;
  if not found or v.payer_id <> v_me then raise exception 'Payment not found.'; end if;
  if v.status <> 'awaiting_payment' or v.expires_at <= now() then
    raise exception 'This payment can no longer be changed.';
  end if;

  select 'coach', c.id, c.pct into v_kind, v_id, v_pct
    from coach_promos c
   where upper(c.code) = v_code and c.active and c.coach_id = v.payee_id and v.kind in ('session', 'package');
  if v_id is null then
    select 'platform', pp.id, pp.pct, pp.audience into v_kind, v_id, v_pct, v_aud
      from platform_promos pp where upper(pp.code) = v_code and pp.active;
  end if;
  if v_id is null then
    if exists (select 1 from coach_promos c where upper(c.code) = v_code and c.active) then
      if v.kind in ('session', 'package') then
        raise exception 'That code is for a different coach.';
      end if;
      raise exception 'That code only works for coach sessions.';
    end if;
    raise exception 'That code does not exist or has ended.';
  end if;

  if v_aud = 'new' and not exists (select 1 from users u where u.id = v_me and u.created_at > now() - interval '30 days') then
    raise exception 'That code is not available to your account.';
  end if;
  -- Activity before this checkout: the subject being paid for was created with the payment, so it does not count.
  -- Event attendance has no creation time; an event that took place in the last 30 days counts.
  if v_aud = 'inactive_30d' and (
       exists (select 1 from bookings b where b.client_id = v_me
                and b.created_at >= now() - interval '30 days' and b.created_at < v.created_at)
    or exists (select 1 from court_reservations cr where cr.client_id = v_me
                and cr.created_at >= now() - interval '30 days' and cr.created_at < v.created_at)
    or exists (select 1 from venue_event_entries ve where ve.client_id = v_me
                and ve.created_at >= now() - interval '30 days' and ve.created_at < v.created_at)
    or exists (select 1 from event_attendees ea join events e on e.id = ea.event_id
                where ea.user_id = v_me and e.starts_at >= now() - interval '30 days' and e.starts_at <= now())) then
    raise exception 'That code is not available to your account.';
  end if;

  -- One member, one code: serialise concurrent applies, then refuse it while another payment carries it.
  perform pg_advisory_xact_lock(hashtext(v_kind || ':' || v_id::text || ':' || v_me::text));
  delete from promo_redemptions r
   where r.promo_kind = v_kind and r.promo_id = v_id and r.user_id = v_me
     and private.payment_given_back(r.payment_id);
  if exists (select 1 from promo_redemptions r where r.promo_kind = v_kind and r.promo_id = v_id and r.user_id = v_me)
     or exists (select 1 from payments p
                 where p.payer_id = v_me and p.id <> p_payment and p.promo_kind = v_kind and p.promo_id = v_id
                   and p.status in ('awaiting_payment', 'charging', 'held', 'closed')
                   and not private.payment_given_back(p.id)) then
    raise exception 'You have already used that code.';
  end if;

  v_orig  := v.price_cents + v.discount_cents;
  v_disc  := round(v_orig * v_pct / 100.0)::int;
  v_price := v_orig - v_disc;
  if v.kind = 'package' and v_price = 0 then
    raise exception 'A 100%% code cannot be used on a session pack.';
  end if;
  select * into v_s from payment_settings;
  update payments p
     set price_cents      = v_price,
         discount_cents   = v_disc,
         list_price_cents = case when v_kind = 'platform' then v_orig else v_price end,
         fee_cents        = case when v_price = 0 then 0 else round(v_price * v_s.fee_bps / 10000.0)::int + v_s.fee_flat_cents end,
         promo_kind       = v_kind,
         promo_id         = v_id,
         promo_code       = v_code
   where p.id = p_payment
  returning * into v;
  return query select v.price_cents, v.discount_cents, v.fee_cents, v.price_cents + v.fee_cents, v.promo_kind;
end $function$;
