-- A pack is a purchase, not a pair of people and a package.
--
-- Usage and cancellation were counted per (client, coach, package) for ever, so
-- a finished or cancelled pack could never be bought again, editing or pausing
-- a pack took sessions from people who had already paid for them, and a refunded
-- one could still be spent through the single-booking function.
--
-- client_package_balances is now the purchase: its size and price are copied
-- when it is bought, and bookings and cancellations point at it.
--
-- Needs 2026-12-20_b_session_times.sql.

-- ---------------------------------------------------------------- the purchase

drop index if exists public.client_package_balances_client_coach_package_unique;
alter table public.client_package_balances
  add column if not exists price_cents int,
  -- The clock, not now(): two purchases in one transaction still have an order.
  add column if not exists created_at timestamptz not null default clock_timestamp();
create index if not exists client_package_balances_purchase_idx
  on public.client_package_balances (client_id, coach_id, package_id, created_at desc);

alter table public.bookings
  -- set null: a purchase whose checkout was never paid is removed, its
  -- cancelled sessions stay as history.
  add column if not exists balance_id uuid references public.client_package_balances(id) on delete set null;
create index if not exists bookings_balance_idx on public.bookings (balance_id) where balance_id is not null;
create index if not exists idx_bookings_package_id on public.bookings (package_id) where package_id is not null;
alter table public.package_cancellations
  add column if not exists balance_id uuid references public.client_package_balances(id) on delete cascade;

insert into public.client_package_balances (client_id, coach_id, package_id, label, used, total)
select b.client_id, b.coach_id, b.package_id, p.sessions || '-session pack', 0, p.sessions
  from public.bookings b join public.packages p on p.id = b.package_id
 where not exists (select 1 from public.client_package_balances c
                    where c.client_id = b.client_id and c.coach_id = b.coach_id and c.package_id = b.package_id)
 group by b.client_id, b.coach_id, b.package_id, p.sessions;
update public.client_package_balances c
   set price_cents = coalesce(
         (select max(b.total_cents) from public.bookings b
           where b.client_id = c.client_id and b.coach_id = c.coach_id and b.package_id = c.package_id
             and b.total_cents > 0),
         (select p.price_cents from public.packages p where p.id = c.package_id), 0)
 where c.price_cents is null;
alter table public.client_package_balances alter column price_cents set default 0;
alter table public.client_package_balances alter column price_cents set not null;
update public.bookings b set balance_id = c.id
  from public.client_package_balances c
 where b.balance_id is null and b.package_id is not null
   and c.client_id = b.client_id and c.coach_id = b.coach_id and c.package_id = b.package_id;
update public.package_cancellations r set balance_id = c.id
  from public.client_package_balances c
 where r.balance_id is null
   and c.client_id = r.client_id and c.coach_id = r.coach_id and c.package_id = r.package_id;

-- `used` is kept for the app version already published. It only ever went up;
-- now it follows the bookings. A no-show keeps its session: the hour was held.
create or replace function private.sync_balance_used()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  if new.balance_id is not null then
    update client_package_balances c
       set used = (select count(*) from bookings b
                    where b.balance_id = c.id and b.status <> 'cancelled')
     where c.id = new.balance_id;
  end if;
  return null;
end $function$;
revoke all on function private.sync_balance_used() from public, anon, authenticated;
drop trigger if exists trg_bookings_sync_balance on public.bookings;
create trigger trg_bookings_sync_balance after insert or update of status on public.bookings
  for each row execute function private.sync_balance_used();
update public.client_package_balances c
   set used = (select count(*) from public.bookings b where b.balance_id = c.id and b.status <> 'cancelled')
 where exists (select 1 from public.bookings b where b.balance_id = c.id);

-- One row per client and package, as before: the purchase that matters now.
-- That is one waiting on a cancellation, else the oldest with sessions left,
-- else the latest. `taken` includes no-shows, which do not come back.
create or replace view public.package_progress with (security_invoker = true) as
select distinct on (p.client_id, p.coach_id, p.package_id)
       p.client_id, p.coach_id, p.package_id, p.total,
       p.pending, p.booked, p.taken, p.awaiting_confirmation,
       greatest(p.total - p.held, 0) as remaining,
       p.balance_id, p.price_cents, p.state
  from (
    select c.id as balance_id, c.client_id, c.coach_id, c.package_id, c.total, c.price_cents, c.created_at,
           n.pending, n.booked, n.taken, n.awaiting_confirmation, n.held,
           case when k.open then 'on_hold'
                when k.settled then 'cancelled'
                when n.held >= c.total then 'used'
                else 'live' end as state
      from client_package_balances c
      cross join lateral (
        select (count(*) filter (where b.status = 'pending'))::int as pending,
               (count(*) filter (where b.status = 'confirmed' and b.scheduled_for >= now()))::int as booked,
               (count(*) filter (where b.status in ('completed', 'no_show')))::int as taken,
               (count(*) filter (where b.status = 'confirmed' and b.scheduled_for < now()))::int as awaiting_confirmation,
               (count(*) filter (where b.status <> 'cancelled'))::int as held
          from bookings b where b.balance_id = c.id) n
      cross join lateral (
        select coalesce(bool_or(r.status in ('requested', 'offered')), false) as open,
               coalesce(bool_or(r.status = 'approved'), false) as settled
          from package_cancellations r where r.balance_id = c.id) k
     where c.package_id is not null
  ) p
 order by p.client_id, p.coach_id, p.package_id,
          case p.state when 'on_hold' then 0 when 'live' then 1 else 2 end,
          case when p.state = 'live' then p.created_at end,
          p.created_at desc;

-- ---------------------------------------------------------------- booking

-- The purchase a booking is made from: the one in progress, or a new one. The
-- price is charged once, when the purchase is opened. Only a new purchase needs
-- the pack to be on sale.
create or replace function private.open_pack(
  p_client uuid, p_coach uuid, p_package uuid, p_wanted int, out balance uuid, out charge int)
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare v package_progress; v_sessions int; v_price int;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_client::text || ':' || p_package::text, 0));

  select * into v from package_progress g
   where g.client_id = p_client and g.coach_id = p_coach and g.package_id = p_package;
  if v.state = 'on_hold' then
    raise exception 'That pack is on hold until its cancellation is settled.';
  end if;
  if v.state = 'live' then
    if p_wanted > v.remaining then
      raise exception 'That pack has % of % sessions left.', v.remaining, v.total;
    end if;
    balance := v.balance_id;
    charge := 0;
    return;
  end if;

  select sessions, price_cents into v_sessions, v_price
    from packages where id = p_package and coach_id = p_coach and active;
  if v_sessions is null then
    raise exception 'That pack is not on sale any more.';
  end if;
  if p_wanted > v_sessions then
    raise exception 'That pack has % sessions. Pick fewer.', v_sessions;
  end if;
  insert into client_package_balances (client_id, coach_id, package_id, label, total, price_cents)
  values (p_client, p_coach, p_package, v_sessions || '-session pack', v_sessions, v_price)
  returning id into balance;
  charge := v_price;
end $function$;
revoke all on function private.open_pack(uuid, uuid, uuid, int) from public, anon, authenticated;

create or replace function private.create_booking_for_coach(
  p_coach uuid, p_scheduled_for timestamptz, p_slot_label text,
  p_package_id uuid default null::uuid, p_slot text default null::text)
 returns uuid
 language plpgsql
 security definer
 set search_path to 'private', 'public', 'extensions'
as $function$
declare
  v_user uuid := require_app_user();
  v_total int; v_balance uuid; v_pct numeric; v_id uuid;
begin
  if p_package_id is not null then
    select o.balance, o.charge into v_balance, v_total
      from private.open_pack(v_user, p_coach, p_package_id, 1) o;
  end if;
  perform private.check_session_time(v_user, p_coach, p_scheduled_for, p_slot);
  if p_package_id is null then
    select price_cents into v_total from coach_profiles where user_id = p_coach;
  end if;

  select pct into v_pct from platform_margins where key = 'session';

  insert into bookings (client_id, coach_id, package_id, balance_id, scheduled_for, slot_label,
                        status, total_cents, commission_cents)
  values (v_user, p_coach, p_package_id, v_balance, p_scheduled_for, p_slot_label,
          'confirmed', v_total, round(v_total * coalesce(v_pct, 12) / 100.0))
  returning id into v_id;
  return v_id;
end $function$;

create or replace function private.book_package_sessions(p_coach uuid, p_package_id uuid, p_slots jsonb)
 returns integer
 language plpgsql
 security definer
 set search_path to 'private', 'public', 'extensions'
as $function$
declare
  v_user uuid := require_app_user();
  v_wanted int := coalesce(jsonb_array_length(p_slots), 0);
  v_balance uuid; v_charge int; v_pct numeric;
  v_slot jsonb; v_at timestamptz;
begin
  if p_package_id is null then
    raise exception 'Pick a pack first.';
  end if;
  if v_wanted = 0 then
    raise exception 'Pick at least one session.';
  end if;

  select o.balance, o.charge into v_balance, v_charge
    from private.open_pack(v_user, p_coach, p_package_id, v_wanted) o;
  select pct into v_pct from platform_margins where key = 'session';

  for v_slot in select * from jsonb_array_elements(p_slots)
  loop
    v_at := (v_slot ->> 'at')::timestamptz;
    perform private.check_session_time(v_user, p_coach, v_at, v_slot ->> 'label');

    insert into bookings (client_id, coach_id, package_id, balance_id, scheduled_for, slot_label,
                          status, total_cents, commission_cents)
    values (v_user, p_coach, p_package_id, v_balance, v_at, v_slot ->> 'label',
            'confirmed', v_charge, round(v_charge * coalesce(v_pct, 12) / 100.0));
    v_charge := 0;
  end loop;

  return v_wanted;
end $function$;

drop function if exists public.package_is_cancelled(uuid, uuid, uuid);

-- ---------------------------------------------------------------- its payment

create or replace function private.bookings_hold_unpaid()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'private'
as $function$
declare v_pay uuid;
begin
  if new.package_id is null then
    if private.payments_enabled('session') and new.total_cents > 0 then new.status := 'pending'; end if;
  elsif private.payments_enabled('package') then
    if new.total_cents > 0 then
      new.status := 'pending';
    else
      select p.id into v_pay from payments p join bookings first on first.id = p.subject_id
       where p.kind = 'package' and first.balance_id = new.balance_id
         and p.status in ('awaiting_payment','charging')
       order by p.created_at desc limit 1;
      if v_pay is not null then
        new.status := 'pending';
        new.payment_id := v_pay;
      else
        select p.id into v_pay from payments p join bookings first on first.id = p.subject_id
         where p.kind = 'package' and first.balance_id = new.balance_id
           and p.status = 'held' and private.payment_unallocated(p.id) > 0
         order by p.created_at desc limit 1;
        if v_pay is not null then new.payment_id := v_pay; end if;
      end if;
    end if;
  end if;
  return new;
end $function$;

create or replace function private.bookings_open_payment()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'private'
as $function$
declare v_kind text := case when new.package_id is null then 'session' else 'package' end; v_id uuid;
begin
  if new.status = 'pending' and new.total_cents > 0 and private.payments_enabled(v_kind) then
    v_id := private.open_payment(v_kind, new.id, new.client_id, new.coach_id, new.total_cents,
                                 (select total from client_package_balances where id = new.balance_id));
    update bookings set payment_id = v_id where id = new.id;
  end if;
  return null;
end $function$;

create or replace function private.cancel_subject(p_payment payments)
 returns void
 language plpgsql
 security definer
 set search_path to 'public', 'private'
as $function$
declare v_balance uuid;
begin
  perform set_config('app.payments_internal', 'on', true);
  if p_payment.kind = 'session' then
    update bookings set status = 'cancelled' where id = p_payment.subject_id and status = 'pending';
  elsif p_payment.kind = 'package' then
    select balance_id into v_balance from bookings where id = p_payment.subject_id;
    update bookings set status = 'cancelled' where payment_id = p_payment.id and status = 'pending';
    -- Never paid, so never bought: the next booking starts a new purchase.
    delete from client_package_balances
     where id = v_balance
       and not exists (select 1 from bookings where balance_id = v_balance
                        and status in ('confirmed','completed','no_show'));
  elsif p_payment.kind = 'court' then
    update court_reservations set status = 'cancelled' where id = p_payment.subject_id and status = 'pending';
  elsif p_payment.kind = 'tournament' then
    update venue_event_entries set status = 'cancelled' where id = p_payment.subject_id and status = 'pending';
  elsif p_payment.kind = 'event' then
    delete from event_attendees
     where event_id = p_payment.subject_id and user_id = p_payment.payer_id and payment = 'pending';
  end if;
  perform set_config('app.payments_internal', 'off', true);
end $function$;

-- What BOOK'D still holds for a purchase. Null when it was never paid here,
-- which is not the same as 0.
create or replace function private.pack_held_cents(p_balance uuid)
 returns int
 language sql
 stable security definer
 set search_path to 'public'
as $function$
  select sum(private.payment_unallocated(p.id))::int
    from payments p join bookings f on f.id = p.subject_id
   where p.kind = 'package' and p.status in ('held', 'closed') and f.balance_id = p_balance;
$function$;
revoke all on function private.pack_held_cents(uuid) from public, anon, authenticated;

create or replace function private.money_text(p_cents int)
 returns text
 language sql
 immutable
 set search_path to ''
as $function$ select '$' || to_char(p_cents / 100.0, 'FM9999990.00') $function$;
revoke all on function private.money_text(int) from public, anon, authenticated;

create or replace function private.package_cancellation_money()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'private'
as $function$
declare v_left int; v_take int; v_rest int; v_hours int; r record;
begin
  if new.status <> 'approved' then return null; end if;
  if tg_op = 'UPDATE' and old.status = 'approved' then return null; end if;
  -- The pack is over, so what is still booked on it is too. The notice about the
  -- pack covers it.
  perform set_config('app.quiet_sessions', 'on', true);
  update bookings set status = 'cancelled'
   where balance_id = new.balance_id and status in ('pending', 'confirmed') and scheduled_for > now();
  perform set_config('app.quiet_sessions', 'off', true);

  v_left := coalesce(new.refund_cents, 0);
  for r in
    select p.id from payments p
     where p.kind = 'package' and p.status = 'held'
       and p.id in (select b.payment_id from bookings b
                     where b.balance_id = new.balance_id and b.payment_id is not null)
     order by p.created_at
       for update of p
  loop
    exit when v_left <= 0;
    v_take := least(v_left, private.payment_unallocated(r.id));
    if v_take > 0 then
      perform private.refund_payment(r.id, v_take, 'package cancellation');
      v_left := v_left - v_take;
    end if;
  end loop;

  select dispute_window_hours into v_hours from payment_settings;
  -- Locked before `payment_unallocated` is read: a release being added at the
  -- same moment would otherwise allocate the same cents.
  for r in
    select p.id, p.rate_bps from payments p
     where p.kind = 'package' and p.status = 'held'
       and p.id in (select b.payment_id from bookings b
                     where b.balance_id = new.balance_id and b.payment_id is not null)
       for update of p
  loop
    v_rest := private.payment_unallocated(r.id);
    if v_rest > 0 then
      insert into payment_releases (payment_id, subject_id, amount_cents, commission_cents, release_at)
      values (r.id, new.id, v_rest, round(v_rest * r.rate_bps / 10000.0)::int,
              now() + make_interval(hours => v_hours))
      on conflict (payment_id, subject_id) do nothing;
    end if;
  end loop;
  return null;
end $function$;

-- ---------------------------------------------------------------- giving it back

-- Which purchase a cancellation is about, and that there is one. The published
-- app sends only the package; anyone could ask a coach to cancel a pack they
-- never bought.
create or replace function private.bind_package_cancellation()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare v package_progress;
begin
  select * into v from package_progress g
   where g.client_id = new.client_id and g.coach_id = new.coach_id and g.package_id = new.package_id;
  if v.balance_id is null or v.state = 'cancelled' then
    raise exception 'You have no sessions on that pack.';
  end if;
  if v.state = 'on_hold' then
    raise exception 'There is already a cancellation open on that pack.';
  end if;
  new.balance_id := v.balance_id;
  return new;
end $function$;
revoke all on function private.bind_package_cancellation() from public, anon, authenticated;
drop trigger if exists trg_package_cancellations_bind on public.package_cancellations;
create trigger trg_package_cancellations_bind before insert on public.package_cancellations
  for each row execute function private.bind_package_cancellation();

-- An offer keeps the request open. Both sides lost their way out the moment a
-- figure was named, and a second request could be opened beside the first.
drop index if exists public.package_cancellations_one_open;
create unique index package_cancellations_one_open on public.package_cancellations (balance_id)
  where status in ('requested', 'offered');
drop policy if exists cancel_client_withdraw on public.package_cancellations;
create policy cancel_client_withdraw on public.package_cancellations for update
  using (client_id = private.current_app_user() and status in ('requested', 'offered'))
  with check (client_id = private.current_app_user() and status = 'withdrawn');
revoke all on public.package_cancellations from anon;
revoke update, delete, truncate on public.package_cancellations from authenticated;
grant update (status) on public.package_cancellations to authenticated;

-- A refund through BOOK'D cannot be more than it still holds. Agreeing on more
-- used to pay less than the two of them had settled on, without a word.
create or replace function private.check_pack_refund(p_balance uuid, p_cents int)
 returns void
 language plpgsql
 stable security definer
 set search_path to 'public'
as $function$
declare v_held int := private.pack_held_cents(p_balance);
begin
  if v_held is not null and p_cents > v_held then
    raise exception 'BOOK''D holds % for this pack, so the refund cannot be more than that.', private.money_text(v_held);
  end if;
end $function$;
revoke all on function private.check_pack_refund(uuid, int) from public, anon, authenticated;

-- The most that can go back through BOOK'D on this request, for the two people
-- in it. Null when the pack was paid to the coach directly.
create or replace function public.pack_refund_limit(p_request uuid)
 returns int
 language plpgsql
 stable security definer
 set search_path to 'public'
as $function$
declare v_me uuid := require_app_user(); v_balance uuid;
begin
  select r.balance_id into v_balance from package_cancellations r
   where r.id = p_request and v_me in (r.client_id, r.coach_id);
  return private.pack_held_cents(v_balance);
end $function$;
revoke all on function public.pack_refund_limit(uuid) from public, anon;
grant execute on function public.pack_refund_limit(uuid) to authenticated;

create or replace function private.decide_package_cancellation(p_id uuid, p_status text, p_refund_cents integer default null::integer)
 returns table(id uuid, status text, refund_cents integer)
 language plpgsql
 security definer
 set search_path to 'private', 'public', 'extensions'
as $function$
declare
  v_me uuid := require_app_user();
  v_row package_cancellations%rowtype;
begin
  if p_status not in ('approved', 'rejected') then
    raise exception 'A request is approved or rejected.';
  end if;

  select * into v_row from package_cancellations r where r.id = p_id for update;
  if v_row.id is null then
    raise exception 'That request no longer exists.';
  end if;
  if v_me <> v_row.coach_id then
    raise exception 'Only the coach can answer this request.';
  end if;
  if v_row.status not in ('requested', 'offered') then
    raise exception 'That request has already been answered.';
  end if;

  if p_status = 'approved' and p_refund_cents is null then
    raise exception 'Say how much you are giving back, even if it is nothing.';
  end if;
  if p_refund_cents is not null and p_refund_cents < 0 then
    raise exception 'A refund cannot be negative.';
  end if;
  if p_status = 'approved' then
    perform private.check_pack_refund(v_row.balance_id, p_refund_cents);
  end if;

  return query
    update package_cancellations r
       set status = p_status,
           refund_cents = case when p_status = 'approved' then p_refund_cents else null end,
           decided_by = v_me,
           decided_at = now()
     where r.id = p_id
    returning r.id, r.status, r.refund_cents;
end $function$;

create or replace function private.offer_package_refund(p_request uuid, p_cents integer, p_note text default null::text)
 returns table(id uuid, amount_cents integer)
 language plpgsql
 security definer
 set search_path to 'private', 'public', 'extensions'
as $function$
declare
  v_me uuid := require_app_user();
  v_row package_cancellations%rowtype;
  v_last uuid;
begin
  if p_cents is null or p_cents < 0 then
    raise exception 'Offer an amount of 0 or more.';
  end if;

  select * into v_row from package_cancellations r where r.id = p_request for update;
  if v_row.id is null then
    raise exception 'That request no longer exists.';
  end if;
  if v_me <> v_row.client_id and v_me <> v_row.coach_id then
    raise exception 'That request is not yours.';
  end if;
  if v_row.status not in ('requested', 'offered') then
    raise exception 'That request has already been settled.';
  end if;
  perform private.check_pack_refund(v_row.balance_id, p_cents);

  select o.offered_by into v_last
    from package_refund_offers o
   where o.request_id = p_request
   order by o.seq desc
   limit 1;
  if v_last = v_me then
    raise exception 'Your offer is on the table. Wait for an answer, or they can counter it.';
  end if;

  update package_cancellations r set status = 'offered' where r.id = p_request;

  return query
    insert into package_refund_offers (request_id, offered_by, amount_cents, note)
    values (p_request, v_me, p_cents, nullif(btrim(coalesce(p_note, '')), ''))
    returning package_refund_offers.id, package_refund_offers.amount_cents;
end $function$;

create or replace function private.accept_package_refund(p_request uuid)
 returns table(id uuid, status text, refund_cents integer)
 language plpgsql
 security definer
 set search_path to 'private', 'public', 'extensions'
as $function$
declare
  v_me uuid := require_app_user();
  v_row package_cancellations%rowtype;
  v_offer package_refund_offers%rowtype;
begin
  select * into v_row from package_cancellations r where r.id = p_request for update;
  if v_row.id is null then
    raise exception 'That request no longer exists.';
  end if;
  if v_me <> v_row.client_id and v_me <> v_row.coach_id then
    raise exception 'That request is not yours.';
  end if;
  if v_row.status <> 'offered' then
    raise exception 'There is no offer to accept yet.';
  end if;

  select * into v_offer
    from package_refund_offers o
   where o.request_id = p_request
   order by o.seq desc
   limit 1;
  if v_offer.id is null then
    raise exception 'There is no offer to accept yet.';
  end if;
  if v_offer.offered_by = v_me then
    raise exception 'That is your own offer. They accept it, or counter.';
  end if;
  -- A session may have taken place since the figure was named.
  perform private.check_pack_refund(v_row.balance_id, v_offer.amount_cents);

  return query
    update package_cancellations r
       set status = 'approved',
           refund_cents = v_offer.amount_cents,
           decided_by = v_me,
           decided_at = now()
     where r.id = p_request
    returning r.id, r.status, r.refund_cents;
end $function$;

create or replace function public.cancel_unused_package(p_coach uuid, p_package uuid)
 returns table(id uuid, refund_cents integer, moved boolean)
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_me      uuid := require_app_user();
  v_pack    package_progress;
  v_price   int;
  v_held    int;
  v_request uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended(v_me::text || ':' || p_package::text, 0));
  select * into v_pack from package_progress g
   where g.client_id = v_me and g.coach_id = p_coach and g.package_id = p_package;
  if v_pack.balance_id is null then
    raise exception 'You have no sessions on that pack.';
  end if;
  if v_pack.state = 'on_hold' then
    raise exception 'There is already a cancellation open on that pack.';
  end if;
  if v_pack.state = 'cancelled' then
    raise exception 'That pack is already cancelled.';
  end if;
  if v_pack.taken > 0 or exists (
    select 1 from bookings b
     where b.balance_id = v_pack.balance_id
       and b.status in ('pending', 'confirmed') and b.scheduled_for <= now()
  ) then
    raise exception 'The time of a session from this pack has already passed. Ask to cancel instead, and settle the amount together.';
  end if;

  perform 1 from payments p join bookings f on f.id = p.subject_id
   where p.kind = 'package' and f.balance_id = v_pack.balance_id
     for update of p;
  v_held := private.pack_held_cents(v_pack.balance_id);
  v_price := coalesce(v_held, v_pack.price_cents);

  -- One notice about the pack says it; not one for every session in it.
  perform set_config('app.quiet_sessions', 'on', true);
  update bookings b set status = 'cancelled'
   where b.balance_id = v_pack.balance_id and b.status in ('pending', 'confirmed');
  perform set_config('app.quiet_sessions', 'off', true);

  -- An unpaid checkout ended with its sessions, and the purchase with it: there
  -- is nothing left to cancel or give back.
  if not exists (select 1 from client_package_balances c where c.id = v_pack.balance_id) then
    return query select null::uuid, 0, false;
    return;
  end if;

  insert into package_cancellations
    (client_id, coach_id, package_id, reason, status, refund_cents, decided_by, decided_at)
  values
    (v_me, p_coach, p_package, 'No sessions taken', 'approved', v_price, v_me, now())
  returning package_cancellations.id into v_request;

  return query select v_request, v_price, v_held is not null and v_price > 0;
end $function$;

-- ---------------------------------------------------------------- telling people

create or replace function public.notify_package_cancellation()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'private', 'extensions'
as $function$
declare v_client text; v_coach text; v_to uuid; v_title text; v_body text; v_refund text;
begin
  if tg_op = 'UPDATE' and new.status is not distinct from old.status then return new; end if;
  select coalesce(name, 'A client') into v_client from users where id = new.client_id;
  select coalesce(name, 'Your coach') into v_coach from users where id = new.coach_id;
  -- Fires before the refund row exists, so ask whether BOOK'D holds money for it.
  v_refund := case
    when coalesce(new.refund_cents, 0) = 0 then 'No refund is due.'
    when private.pack_held_cents(new.balance_id) is not null
      then private.money_text(new.refund_cents) || ' goes back to how the pack was paid.'
    else private.money_text(new.refund_cents)
      || ' is to be given back. BOOK''D does not move this money, so arrange it directly.' end;

  if new.status = 'requested' then
    v_to := new.coach_id;
    v_title := v_client || ' asked to cancel a pack';
    v_body := nullif(new.reason, '');
  elsif new.status = 'approved' and tg_op = 'INSERT' then
    v_to := new.coach_id;
    v_title := v_client || ' cancelled a pack';
    v_body := 'No session had taken place. ' || v_refund;
  elsif new.status = 'approved' and new.decided_by = new.client_id then
    v_to := new.coach_id;
    v_title := v_client || ' accepted your offer, and the pack is cancelled';
    v_body := v_refund;
  elsif new.status = 'approved' then
    v_to := new.client_id;
    v_title := v_coach || ' agreed, and your pack is cancelled';
    v_body := v_refund;
  elsif new.status = 'rejected' then
    v_to := new.client_id;
    v_title := v_coach || ' declined your cancellation';
    v_body := 'You can use the pack again.';
  elsif new.status = 'withdrawn' then
    v_to := new.coach_id;
    v_title := v_client || ' took back their cancellation';
    v_body := 'They can use the pack again.';
  else
    return new;
  end if;

  insert into notifications (user_id, type, title, body)
  values (v_to, 'booking'::notif_type, v_title, v_body);
  return new;
end $function$;

create or replace function public.notify_refund_offer()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'private', 'extensions'
as $function$
declare v_row package_cancellations%rowtype; v_to uuid; v_from text;
begin
  select * into v_row from package_cancellations r where r.id = new.request_id;
  if v_row.id is null then return new; end if;
  v_to := case when new.offered_by = v_row.client_id then v_row.coach_id else v_row.client_id end;
  select u.name into v_from from users u where u.id = new.offered_by;

  insert into notifications (user_id, type, title, body)
  values (v_to, 'booking'::notif_type,
          coalesce(v_from, 'They')
            || case when new.offered_by = v_row.client_id then ' asked for ' else ' offered ' end
            || private.money_text(new.amount_cents) || ' back',
          coalesce(new.note, 'Accept it, or counter with your own figure.'));
  return new;
end $function$;

-- ---------------------------------------------------------------- leaving

-- Stopping also has to settle what clients are still owed, and leaves the person
-- a member profile: with neither profile the app takes them for a new sign-up.
create or replace function public.stop_coaching()
 returns void
 language plpgsql
 security definer
 set search_path to 'public', 'private', 'pg_temp'
as $function$
declare
  me uuid := private.current_app_user();
  n integer;
begin
  if me is null then
    raise exception 'Sign in first.' using errcode = 'P0001';
  end if;

  select count(*) into n from public.bookings
   where coach_id = me and status in ('pending', 'confirmed') and scheduled_for >= now();
  if n > 0 then
    raise exception 'You still have % session(s) booked. Finish or cancel them before you stop coaching.', n
      using errcode = 'P0001';
  end if;

  select count(*) into n from public.bookings
   where coach_id = me and status = 'confirmed' and scheduled_for < now() and coach_confirmed_at is null;
  if n > 0 then
    raise exception 'You have % past session(s) you have not answered for. Say whether they happened before you stop coaching.', n
      using errcode = 'P0001';
  end if;

  select count(*) into n from public.package_progress where coach_id = me and state = 'on_hold';
  if n > 0 then
    raise exception 'You still have % pack cancellation(s) to settle before you stop coaching.', n
      using errcode = 'P0001';
  end if;

  select count(*) into n from public.package_progress where coach_id = me and state = 'live';
  if n > 0 then
    raise exception '% client pack(s) still have sessions left. Finish or settle them before you stop coaching.', n
      using errcode = 'P0001';
  end if;

  insert into public.partner_profiles (user_id, sport_id, bio)
  select user_id, sport_id, bio from public.coach_profiles where user_id = me
  on conflict do nothing;
  delete from public.coach_profiles where user_id = me;
end $function$;
