-- Fulfilment and free cancel. Passes when it raises 'ALL FULFILMENT CHECKS PASSED'.
-- From check 14 on: blocks, hours, purchases, moving and calling off a session, ratings
-- (migrations 2026-12-20_a to _e). Everything rolls back.
do $$
declare
  v_me_auth uuid := gen_random_uuid(); v_coach_auth uuid := gen_random_uuid(); v_x_auth uuid := gen_random_uuid();
  v_me uuid; v_coach uuid;
  v_pkg uuid; v_pkg2 uuid; v_pkg3 uuid;
  v_b uuid; v_future uuid; v_cancelled uuid; v_pending uuid; v_restore uuid;
  v_past timestamptz := now() - interval '2 days';
  v_t timestamptz := timestamptz '2020-01-01 00:00+00';
  v_err text; v_status text; v_n int; v_c boolean; v_k boolean; v_cancel_id uuid; v_refund int;
  v_x uuid; v_c1 text; v_c2 text; v_c3 text;
  -- 5:30 PM in Beirut, far enough ahead to stay clear of the sessions above.
  v_day timestamptz := ((current_date + 20) + time '17:30') at time zone 'Asia/Beirut';
begin
  insert into auth.users (id) values (v_me_auth), (v_coach_auth), (v_x_auth);
  set local role service_role;
  select id into v_me from users where auth_id = v_me_auth;
  select id into v_coach from users where auth_id = v_coach_auth;
  insert into coach_profiles (user_id, headline, price_cents) values (v_coach, 'ZZ fulfil coach', 5000);
  insert into packages (coach_id, sessions, price_cents, active) values (v_coach, 4, 20000, true) returning id into v_pkg;
  insert into packages (coach_id, sessions, price_cents, active) values (v_coach, 4, 20000, true) returning id into v_pkg2;
  insert into packages (coach_id, sessions, price_cents, active) values (v_coach, 4, 20000, true) returning id into v_pkg3;
  insert into bookings (client_id, coach_id, scheduled_for, slot_label, status)
    values (v_me, v_coach, v_past, 'ZZ past', 'confirmed') returning id into v_b;
  insert into bookings (client_id, coach_id, scheduled_for, slot_label, status)
    values (v_me, v_coach, now() + interval '2 days', 'ZZ future', 'confirmed') returning id into v_future;
  insert into bookings (client_id, coach_id, scheduled_for, slot_label, status)
    values (v_me, v_coach, v_past, 'ZZ cancelled', 'cancelled') returning id into v_cancelled;

  -- 1. The coach confirms, the client has not: it stays confirmed.
  set local role authenticated;
  perform set_config('request.jwt.claims', json_build_object('sub', v_coach_auth::text, 'role', 'authenticated')::text, true);
  select f.status, f.coach_confirmed, f.client_confirmed into v_status, v_c, v_k from confirm_session_fulfilled(v_b) f;
  if v_status <> 'confirmed' or not v_c or v_k then raise exception 'FAIL 1: after coach only: status %, coach %, client %', v_status, v_c, v_k; end if;
  if (select status from bookings where id = v_b) <> 'confirmed' then raise exception 'FAIL 1b: stored status moved'; end if;
  set local role service_role;
  select count(*) into v_n from notifications where user_id = v_me and title like '% confirmed your session happened';
  if v_n <> 1 then raise exception 'FAIL 1c: % notifications to the client, expected 1', v_n; end if;

  -- 2. The client then confirms: completed (the client could never write that on their own).
  set local role authenticated;
  perform set_config('request.jwt.claims', json_build_object('sub', v_me_auth::text, 'role', 'authenticated')::text, true);
  select f.status, f.coach_confirmed, f.client_confirmed into v_status, v_c, v_k from confirm_session_fulfilled(v_b) f;
  if v_status <> 'completed' or not v_c or not v_k then raise exception 'FAIL 2: after both: status %, coach %, client %', v_status, v_c, v_k; end if;
  if (select status from bookings where id = v_b) <> 'completed' then raise exception 'FAIL 2b: stored status is not completed'; end if;
  set local role service_role;
  select count(*) into v_n from notifications where user_id = v_coach and title = 'Session confirmed by both of you';
  if v_n <> 1 then raise exception 'FAIL 2c: % settled notifications to the coach, expected 1', v_n; end if;

  -- 3. Confirming twice does not move the stamp. now() is frozen in a transaction, so
  -- pin each stamp to a past date first and see that it survives a second confirm.
  update bookings set coach_confirmed_at = v_t, client_confirmed_at = v_t where id = v_b;
  set local role authenticated;
  perform confirm_session_fulfilled(v_b);
  perform set_config('request.jwt.claims', json_build_object('sub', v_coach_auth::text, 'role', 'authenticated')::text, true);
  perform confirm_session_fulfilled(v_b);
  set local role service_role;
  if exists (select 1 from bookings where id = v_b and (coach_confirmed_at <> v_t or client_confirmed_at <> v_t)) then
    raise exception 'FAIL 3: a second confirmation moved a stamp';
  end if;
  if (select status from bookings where id = v_b) <> 'completed' then raise exception 'FAIL 3b: second confirmation changed the status'; end if;

  -- 4. A stranger is refused.
  set local role authenticated;
  perform set_config('request.jwt.claims', json_build_object('sub', v_x_auth::text, 'role', 'authenticated')::text, true);
  begin
    perform confirm_session_fulfilled(v_b);
    raise exception 'FAIL 4: a stranger confirmed a session';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL%' then raise; end if;
    if v_err <> 'That session is not yours.' then raise exception 'FAIL 4b: %', v_err; end if;
  end;

  -- 5. Confirming before scheduled_for is refused, for both parties.
  perform set_config('request.jwt.claims', json_build_object('sub', v_me_auth::text, 'role', 'authenticated')::text, true);
  begin
    perform confirm_session_fulfilled(v_future);
    raise exception 'FAIL 5: confirmed a session that has not started';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL%' then raise; end if;
    if v_err <> 'That session has not started yet.' then raise exception 'FAIL 5b: %', v_err; end if;
  end;
  perform set_config('request.jwt.claims', json_build_object('sub', v_coach_auth::text, 'role', 'authenticated')::text, true);
  begin
    perform confirm_session_fulfilled(v_future);
    raise exception 'FAIL 5c: the coach confirmed a session that has not started';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL%' then raise; end if;
    if v_err <> 'That session has not started yet.' then raise exception 'FAIL 5d: %', v_err; end if;
  end;

  -- 6. Confirming a cancelled session is refused.
  begin
    perform confirm_session_fulfilled(v_cancelled);
    raise exception 'FAIL 6: confirmed a cancelled session';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL%' then raise; end if;
    if v_err <> 'That session was cancelled.' then raise exception 'FAIL 6b: %', v_err; end if;
  end;

  -- 7. Cancelling a pack with nothing completed: approved at the full price, live sessions cancelled.
  set local role service_role;
  insert into bookings (client_id, coach_id, package_id, scheduled_for, slot_label, status)
  values (v_me, v_coach, v_pkg, now() + interval '5 days', 'A', 'confirmed'),
         (v_me, v_coach, v_pkg, now() + interval '6 days', 'B', 'pending');
  -- Rows written by hand need the purchase a real booking would have opened.
  insert into client_package_balances (client_id, coach_id, package_id, total, price_cents) values (v_me, v_coach, v_pkg, 4, 20000);
  update bookings b set balance_id = c.id from client_package_balances c where c.package_id = b.package_id and b.package_id = v_pkg;
  set local role authenticated;
  perform set_config('request.jwt.claims', json_build_object('sub', v_me_auth::text, 'role', 'authenticated')::text, true);
  select c.id, c.refund_cents into v_cancel_id, v_refund from cancel_unused_package(v_coach, v_pkg) c;
  if v_refund <> 20000 then raise exception 'FAIL 7: refund %, expected the full 20000', v_refund; end if;
  set local role service_role;
  if not exists (select 1 from package_cancellations where id = v_cancel_id and status = 'approved'
                    and refund_cents = 20000 and decided_by = v_me and client_id = v_me and package_id = v_pkg) then
    raise exception 'FAIL 7b: no approved full-price cancellation row';
  end if;
  if exists (select 1 from bookings where package_id = v_pkg and status <> 'cancelled') then
    raise exception 'FAIL 7c: a session of the cancelled pack is still live';
  end if;

  -- 8. Cancelling a pack with one completed session is refused, pointing at the ask.
  insert into bookings (client_id, coach_id, package_id, scheduled_for, slot_label, status)
  values (v_me, v_coach, v_pkg2, now() - interval '3 days', 'A', 'completed'),
         (v_me, v_coach, v_pkg2, now() + interval '7 days', 'B', 'confirmed');
  insert into client_package_balances (client_id, coach_id, package_id, total, price_cents) values (v_me, v_coach, v_pkg2, 4, 20000);
  update bookings b set balance_id = c.id from client_package_balances c where c.package_id = b.package_id and b.package_id = v_pkg2;
  set local role authenticated;
  begin
    perform cancel_unused_package(v_coach, v_pkg2);
    raise exception 'FAIL 8: cancelled a pack with a completed session';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL%' then raise; end if;
    if v_err not like '%Ask to cancel instead%' then raise exception 'FAIL 8b: %', v_err; end if;
  end;
  set local role service_role;
  select count(*) into v_n from package_cancellations where package_id = v_pkg2;
  if v_n <> 0 then raise exception 'FAIL 8c: % cancellation rows written for a used pack', v_n; end if;
  if (select count(*) from bookings where package_id = v_pkg2 and status = 'confirmed') <> 1 then
    raise exception 'FAIL 8d: a refused cancel still touched the sessions';
  end if;

  -- 9. Cancelling twice is refused and leaves one open request.
  insert into bookings (client_id, coach_id, package_id, scheduled_for, slot_label, status)
  values (v_me, v_coach, v_pkg3, now() + interval '8 days', 'A', 'confirmed');
  insert into client_package_balances (client_id, coach_id, package_id, total, price_cents) values (v_me, v_coach, v_pkg3, 4, 20000);
  update bookings b set balance_id = c.id from client_package_balances c where c.package_id = b.package_id and b.package_id = v_pkg3;
  set local role authenticated;
  perform cancel_unused_package(v_coach, v_pkg3);
  begin
    perform cancel_unused_package(v_coach, v_pkg3);
    raise exception 'FAIL 9: cancelled the same pack twice';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL%' then raise; end if;
    if v_err <> 'That pack is already cancelled.' then raise exception 'FAIL 9b: %', v_err; end if;
  end;
  set local role service_role;
  select count(*) into v_n from package_cancellations where package_id = v_pkg3 and status in ('requested', 'offered', 'approved');
  if v_n <> 1 then raise exception 'FAIL 9c: % open requests, expected 1', v_n; end if;

  -- 10. A pending session cannot be confirmed, by either side. With payments off it is
  -- waiting on the coach; with payments on it is unpaid.
  set local role service_role;
  insert into bookings (client_id, coach_id, scheduled_for, slot_label, status)
  values (v_me, v_coach, now() - interval '5 days', 'ZZ pending', 'pending') returning id into v_pending;
  set local role authenticated;
  perform set_config('request.jwt.claims', json_build_object('sub', v_coach_auth::text, 'role', 'authenticated')::text, true);
  begin
    perform confirm_session_fulfilled(v_pending);
    raise exception 'FAIL 10: the coach confirmed an unpaid session';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL%' then raise; end if;
    if v_err <> 'This session has not been confirmed by the coach yet.' then raise exception 'FAIL 10b: %', v_err; end if;
  end;
  perform set_config('request.jwt.claims', json_build_object('sub', v_me_auth::text, 'role', 'authenticated')::text, true);
  begin
    perform confirm_session_fulfilled(v_pending);
    raise exception 'FAIL 10c: the client confirmed an unpaid session';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL%' then raise; end if;
    if v_err <> 'This session has not been confirmed by the coach yet.' then raise exception 'FAIL 10d: %', v_err; end if;
  end;
  set local role service_role;
  if exists (select 1 from bookings where id = v_pending and (status <> 'pending' or coach_confirmed_at is not null or client_confirmed_at is not null)) then
    raise exception 'FAIL 10e: a refused confirmation still touched the booking';
  end if;
  update payment_settings set enabled_kinds = array['session'];
  set local role authenticated;
  perform set_config('request.jwt.claims', json_build_object('sub', v_coach_auth::text, 'role', 'authenticated')::text, true);
  begin
    perform confirm_session_fulfilled(v_pending);
    raise exception 'FAIL 10f: the coach confirmed an unpaid session with payments on';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL%' then raise; end if;
    if v_err <> 'This session has not been paid for yet.' then raise exception 'FAIL 10g: %', v_err; end if;
  end;
  set local role service_role;
  update payment_settings set enabled_kinds = '{}';

  -- 11. Nobody books themselves: a direct insert and the booking RPC both refuse.
  begin
    insert into bookings (client_id, coach_id, scheduled_for, slot_label, status)
    values (v_coach, v_coach, now() + interval '9 days', 'ZZ self', 'confirmed');
    raise exception 'FAIL 11: a coach booked themselves';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL%' then raise; end if;
    if v_err <> 'You cannot book a session with yourself.' then raise exception 'FAIL 11b: %', v_err; end if;
  end;
  set local role authenticated;
  perform set_config('request.jwt.claims', json_build_object('sub', v_coach_auth::text, 'role', 'authenticated')::text, true);
  begin
    perform create_booking_for_coach(v_coach, now() + interval '10 days', 'ZZ self rpc', null, null);
    raise exception 'FAIL 11c: a coach booked themselves through the RPC';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL%' then raise; end if;
    if v_err <> 'You cannot book a session with yourself.' then raise exception 'FAIL 11d: %', v_err; end if;
  end;

  -- 12. The completion write puts app.payments_internal back as it found it.
  set local role service_role;
  insert into bookings (client_id, coach_id, scheduled_for, slot_label, status)
  values (v_me, v_coach, now() - interval '6 days', 'ZZ restore', 'confirmed') returning id into v_restore;
  set local role authenticated;
  perform set_config('request.jwt.claims', json_build_object('sub', v_coach_auth::text, 'role', 'authenticated')::text, true);
  perform confirm_session_fulfilled(v_restore);
  perform set_config('request.jwt.claims', json_build_object('sub', v_me_auth::text, 'role', 'authenticated')::text, true);
  perform set_config('app.payments_internal', 'on', true);
  perform confirm_session_fulfilled(v_restore);
  if current_setting('app.payments_internal', true) is distinct from 'on' then
    raise exception 'FAIL 12: the flag was left at %, the caller had it on', current_setting('app.payments_internal', true);
  end if;
  perform set_config('app.payments_internal', 'off', true);
  set local role service_role;
  if (select status from bookings where id = v_restore) <> 'completed' then raise exception 'FAIL 12b: not completed'; end if;
  -- and from off it ends off
  insert into bookings (client_id, coach_id, scheduled_for, slot_label, status)
  values (v_me, v_coach, now() - interval '7 days', 'ZZ restore off', 'confirmed') returning id into v_restore;
  set local role authenticated;
  perform set_config('request.jwt.claims', json_build_object('sub', v_coach_auth::text, 'role', 'authenticated')::text, true);
  perform confirm_session_fulfilled(v_restore);
  perform set_config('request.jwt.claims', json_build_object('sub', v_me_auth::text, 'role', 'authenticated')::text, true);
  perform confirm_session_fulfilled(v_restore);
  if coalesce(current_setting('app.payments_internal', true), 'off') not in ('off', '') then
    raise exception 'FAIL 12c: the flag was left on';
  end if;

  -- 13. A pack whose only session is in the past and nobody marked it done is refused
  -- with the negotiation message, not the booking guard's 'already started'.
  set local role service_role;
  insert into packages (coach_id, sessions, price_cents, active) values (v_coach, 4, 20000, true) returning id into v_pkg;
  insert into bookings (client_id, coach_id, package_id, scheduled_for, slot_label, status)
  values (v_me, v_coach, v_pkg, now() - interval '1 day', 'ZZ past unmarked', 'confirmed');
  insert into client_package_balances (client_id, coach_id, package_id, total, price_cents) values (v_me, v_coach, v_pkg, 4, 20000);
  update bookings b set balance_id = c.id from client_package_balances c where c.package_id = b.package_id and b.package_id = v_pkg;
  set local role authenticated;
  perform set_config('request.jwt.claims', json_build_object('sub', v_me_auth::text, 'role', 'authenticated')::text, true);
  begin
    perform cancel_unused_package(v_coach, v_pkg);
    raise exception 'FAIL 13: cancelled a pack with a past unmarked session';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL%' then raise; end if;
    if v_err not like '%Ask to cancel instead%' then raise exception 'FAIL 13b: %', v_err; end if;
  end;
  set local role service_role;
  if (select status from bookings where package_id = v_pkg) <> 'confirmed' then
    raise exception 'FAIL 13c: a refused cancel touched the session';
  end if;

  select id into v_x from users where auth_id = v_x_auth;
  v_c1 := json_build_object('sub', v_me_auth::text, 'role', 'authenticated')::text;
  v_c2 := json_build_object('sub', v_coach_auth::text, 'role', 'authenticated')::text;
  v_c3 := json_build_object('sub', v_x_auth::text, 'role', 'authenticated')::text;

  -- 14. No hours set: not bookable. With hours: the label has to be the Beirut time of the instant.
  set local role authenticated;
  perform set_config('request.jwt.claims', v_c1, true);
  begin
    perform create_booking_for_coach(v_coach, v_day, 'ZZ', null, '5:30 PM');
    raise exception 'FAIL 14: booked a coach with no hours';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err not like 'This coach has not set their hours yet%' then raise exception 'FAIL 14a: %', v_err; end if;
  end;
  set local role service_role;
  insert into coach_availability (coach_id, weekday, slot)
  select v_coach, d, to_char(timestamp '2000-01-01' + m * interval '30 minutes', 'FMHH12:MI AM')
    from generate_series(0, 6) d, generate_series(0, 47) m;
  insert into coach_blackouts (coach_id, on_date) values (v_coach, current_date + 22);
  set local role authenticated;
  begin
    perform create_booking_for_coach(v_coach, v_day, 'ZZ', null, '6:30 PM');
    raise exception 'FAIL 14b: a label from another time zone was accepted';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err not like 'That time is 5:30 PM in Beirut, not 6:30 PM.%' then raise exception 'FAIL 14c: %', v_err; end if;
  end;
  -- Half past midnight in Beirut is still the day before in UTC.
  begin
    perform create_booking_for_coach(v_coach, ((current_date + 22) + time '00:30') at time zone 'Asia/Beirut', 'ZZ', null, '12:30 AM');
    raise exception 'FAIL 14d: booked on a day off';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err not like 'That coach is not available on %' then raise exception 'FAIL 14e: %', v_err; end if;
  end;
  begin
    perform create_booking_for_coach(v_coach, now() - interval '1 hour', 'ZZ', null, null);
    raise exception 'FAIL 14f: booked in the past';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err not like 'That time has already passed%' then raise exception 'FAIL 14g: %', v_err; end if;
  end;

  -- 15. A session takes an hour, for the client and for the coach.
  v_b := create_booking_for_coach(v_coach, v_day, 'ZZ', null, '5:30 PM');
  begin
    perform create_booking_for_coach(v_coach, v_day + interval '30 minutes', 'ZZ', null, '6:00 PM');
    raise exception 'FAIL 15: a client double-booked themselves';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err not like 'You already have a session around 6:00 PM%' then raise exception 'FAIL 15a: %', v_err; end if;
  end;
  perform set_config('request.jwt.claims', v_c3, true);
  begin
    perform create_booking_for_coach(v_coach, v_day - interval '30 minutes', 'ZZ', null, '5:00 PM');
    raise exception 'FAIL 15b: two clients overlap';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err not like '5:00 PM on % is already taken%' then raise exception 'FAIL 15c: %', v_err; end if;
  end;
  if (select count(*) from coach_busy_times(v_coach) t where t = v_day) <> 1 then raise exception 'FAIL 15d: the taken time is not reported'; end if;
  if exists (select 1 from bookings) then raise exception 'FAIL 15e: a stranger can read the booking itself'; end if;

  -- 16. Moving it: half an hour later does not clash with itself, the price stays, the coach hears both times.
  perform set_config('request.jwt.claims', v_c1, true);
  perform reschedule_session(v_b, v_day + interval '30 minutes', '6:00 PM');
  set local role service_role;
  if not exists (select 1 from bookings where id = v_b and scheduled_for = v_day + interval '30 minutes'
                    and slot_label = '6:00 PM' and total_cents = 5000 and status = 'confirmed') then raise exception 'FAIL 16: not moved'; end if;
  if not exists (select 1 from notifications where user_id = v_coach and title like '% moved your session'
                    and body = 'From ' || private.session_when(v_day) || ' to ' || private.session_when(v_day + interval '30 minutes') || '.') then
    raise exception 'FAIL 16a: the coach was not told both times';
  end if;
  set local role authenticated;
  perform set_config('request.jwt.claims', v_c3, true);
  begin
    perform reschedule_session(v_b, v_day, '5:30 PM');
    raise exception 'FAIL 16b: a stranger moved it';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err <> 'That session is not yours.' then raise exception 'FAIL 16c: %', v_err; end if;
  end;

  -- 17. The coach cancels it: the client is told. Nobody can bring it back.
  perform set_config('request.jwt.claims', v_c2, true);
  update bookings set status = 'cancelled' where id = v_b;
  begin
    update bookings set status = 'confirmed' where id = v_b;
    raise exception 'FAIL 17: a cancelled session was revived';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err <> 'That session is already closed.' then raise exception 'FAIL 17a: %', v_err; end if;
  end;
  set local role service_role;
  if not exists (select 1 from notifications where user_id = v_me and title like '% cancelled your session'
                    and body = private.session_when(v_day + interval '30 minutes')) then raise exception 'FAIL 17b: the client was not told'; end if;
  if exists (select 1 from notifications where user_id = v_coach and title like '% cancelled your session') then
    raise exception 'FAIL 17c: the coach was told about their own cancel';
  end if;

  -- 18. Buying twice, and editing after the sale.
  insert into packages (coach_id, sessions, price_cents, active) values (v_coach, 2, 10000, true) returning id into v_pkg;
  set local role authenticated;
  perform set_config('request.jwt.claims', v_c1, true);
  perform book_package_sessions(v_coach, v_pkg, jsonb_build_array(jsonb_build_object('at', v_day, 'label', '5:30 PM')));
  set local role service_role;
  update packages set sessions = 1, price_cents = 500, active = false where id = v_pkg;
  set local role authenticated;
  if (select (total, remaining, price_cents, state) from package_progress where package_id = v_pkg) is distinct from row(2, 1, 10000, 'live'::text) then
    raise exception 'FAIL 18: an edit changed what was bought: %', (select row_to_json(g) from package_progress g where package_id = v_pkg);
  end if;
  perform book_package_sessions(v_coach, v_pkg, jsonb_build_array(jsonb_build_object('at', v_day + interval '1 day')));
  if (select sum(total_cents) from bookings where package_id = v_pkg) <> 10000 then raise exception 'FAIL 18a: charged more than once'; end if;
  begin
    perform book_package_sessions(v_coach, v_pkg, jsonb_build_array(jsonb_build_object('at', v_day + interval '3 days')));
    raise exception 'FAIL 18b: bought a pack that is off sale';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err <> 'That pack is not on sale any more.' then raise exception 'FAIL 18c: %', v_err; end if;
  end;
  set local role service_role;
  update packages set sessions = 2, price_cents = 15000, active = true where id = v_pkg;
  set local role authenticated;
  perform create_booking_for_coach(v_coach, v_day + interval '3 days', 'ZZ', v_pkg, null);
  if (select (total, remaining, price_cents) from package_progress where package_id = v_pkg) is distinct from row(2, 1, 15000) then
    raise exception 'FAIL 18d: the second purchase is not the one in progress';
  end if;
  if (select array_agg(used order by created_at) from client_package_balances where package_id = v_pkg) <> array[2, 1] then
    raise exception 'FAIL 18e: used counters %', (select array_agg(used order by created_at) from client_package_balances where package_id = v_pkg);
  end if;
  -- Every session cancelled and booked again: still the same purchase.
  update bookings set status = 'cancelled' where package_id = v_pkg and scheduled_for = v_day + interval '3 days';
  perform book_package_sessions(v_coach, v_pkg, jsonb_build_array(jsonb_build_object('at', v_day + interval '4 days')));
  if (select total_cents from bookings where package_id = v_pkg and scheduled_for = v_day + interval '4 days') <> 0 then
    raise exception 'FAIL 18f: charged again after a cancelled session';
  end if;

  -- 19. A cancellation on the table stops the pack, for both booking functions; either side can call it off.
  perform set_config('request.jwt.claims', v_c3, true);
  begin
    insert into package_cancellations (client_id, coach_id, package_id) values (v_x, v_coach, v_pkg);
    raise exception 'FAIL 19: asked to cancel a pack they never bought';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err <> 'You have no sessions on that pack.' then raise exception 'FAIL 19a: %', v_err; end if;
  end;
  perform set_config('request.jwt.claims', v_c1, true);
  insert into package_cancellations (client_id, coach_id, package_id) values (v_me, v_coach, v_pkg) returning id into v_cancel_id;
  perform offer_package_refund(v_cancel_id, 3750, null);
  begin
    perform create_booking_for_coach(v_coach, v_day + interval '5 days', 'ZZ', v_pkg, null);
    raise exception 'FAIL 19b: spent a pack on hold';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err not like 'That pack is on hold%' then raise exception 'FAIL 19c: %', v_err; end if;
  end;
  perform set_config('request.jwt.claims', v_c2, true);
  perform decide_package_cancellation(v_cancel_id, 'rejected', null);
  perform set_config('request.jwt.claims', v_c1, true);
  insert into package_cancellations (client_id, coach_id, package_id) values (v_me, v_coach, v_pkg) returning id into v_cancel_id;
  perform offer_package_refund(v_cancel_id, 3750, null);
  update package_cancellations set status = 'withdrawn' where id = v_cancel_id;
  get diagnostics v_n = row_count;
  if v_n <> 1 then raise exception 'FAIL 19d: an offered request could not be taken back'; end if;
  -- The coach names a figure and the client takes it: the coach is the one to tell.
  insert into package_cancellations (client_id, coach_id, package_id) values (v_me, v_coach, v_pkg) returning id into v_cancel_id;
  perform set_config('request.jwt.claims', v_c2, true);
  perform offer_package_refund(v_cancel_id, 3750, null);
  perform set_config('request.jwt.claims', v_c1, true);
  perform accept_package_refund(v_cancel_id);
  set local role service_role;
  if not exists (select 1 from notifications where user_id = v_coach and title like '% accepted your offer%' and body like '$37.50 is to be given back.%') then
    raise exception 'FAIL 19e: the coach was not told their offer was accepted';
  end if;

  -- 20. A cancelled pack cannot be spent; booking it is a new purchase at today's price.
  set local role authenticated;
  perform create_booking_for_coach(v_coach, v_day + interval '5 days', 'ZZ', v_pkg, null);
  if (select total_cents from bookings where package_id = v_pkg and scheduled_for = v_day + interval '5 days') <> 15000 then
    raise exception 'FAIL 20: a cancelled pack was spent for free';
  end if;
  if (select count(*) from client_package_balances where package_id = v_pkg) <> 3 then raise exception 'FAIL 20a: no new purchase'; end if;

  -- 21. It did not happen. Undone with nobody's answer or only mine; not once the other side said it did.
  set local role service_role;
  update bookings set scheduled_for = now() - interval '9 days' where package_id = v_pkg and scheduled_for = v_day + interval '5 days' returning id into v_b;
  set local role authenticated;
  perform set_config('request.jwt.claims', v_c2, true);
  perform confirm_session_fulfilled(v_b);
  perform set_config('request.jwt.claims', v_c1, true);
  begin
    perform session_did_not_happen(v_b);
    raise exception 'FAIL 21: undid a session the coach confirmed';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err not like 'They already said this session happened%' then raise exception 'FAIL 21a: %', v_err; end if;
  end;
  perform set_config('request.jwt.claims', v_c2, true);
  perform session_did_not_happen(v_b);
  if not exists (select 1 from bookings where id = v_b and status = 'cancelled' and coach_confirmed_at is null) then raise exception 'FAIL 21b: not called off'; end if;
  if (select remaining from package_progress where package_id = v_pkg) <> 2 then raise exception 'FAIL 21c: not back on the pack'; end if;
  set local role service_role;
  if not exists (select 1 from notifications where user_id = v_me and title like '% said your session did not happen' and body like '%It is back on your pack.') then
    raise exception 'FAIL 21d: the client was not told';
  end if;

  -- 22. The coach alone cannot complete a session. A no-show uses one up.
  set local role authenticated;
  perform set_config('request.jwt.claims', v_c1, true);
  perform book_package_sessions(v_coach, v_pkg, jsonb_build_array(jsonb_build_object('at', v_day + interval '6 days')));
  set local role service_role;
  update bookings set scheduled_for = now() - interval '10 days' where package_id = v_pkg and scheduled_for = v_day + interval '6 days' returning id into v_b;
  set local role authenticated;
  perform set_config('request.jwt.claims', v_c2, true);
  begin
    update bookings set status = 'completed' where id = v_b;
    raise exception 'FAIL 22: the coach completed a session alone';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err not like 'A session is done when%' then raise exception 'FAIL 22a: %', v_err; end if;
  end;
  update bookings set status = 'no_show' where id = v_b;
  if (select (taken, remaining) from package_progress where package_id = v_pkg) is distinct from row(1, 1) then raise exception 'FAIL 22b: a no-show came back to the pack'; end if;

  -- 23. Ratings: only after a session both confirmed, only through the function, and they reach the profile.
  set local role service_role;
  insert into bookings (client_id, coach_id, scheduled_for, slot_label, status)
  values (v_me, v_coach, now() + interval '1 second', 'ZZ rate', 'confirmed') returning id into v_b;
  set local role authenticated;
  perform set_config('request.jwt.claims', v_c1, true);
  begin
    perform rate_session(v_b, 5);
    raise exception 'FAIL 23: rated a session that is not done';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err not like 'You can rate it once%' then raise exception 'FAIL 23a: %', v_err; end if;
  end;
  begin
    insert into reviews (subject_id, author_id, stars) values (v_coach, v_me, 1);
    raise exception 'FAIL 23b: wrote a review directly';
  exception when insufficient_privilege then null;
  end;
  set local role service_role;
  update bookings set status = 'completed' where id = v_b;
  set local role authenticated;
  perform rate_session(v_b, 5);
  perform rate_session(v_b, 4);
  if (select (rating_avg, reviews_count, sessions_count) from coach_profiles where user_id = v_coach) is distinct from row(4.00::numeric, 1, 1) then
    raise exception 'FAIL 23c: profile says %', (select row(rating_avg, reviews_count, sessions_count) from coach_profiles where user_id = v_coach);
  end if;
  perform set_config('request.jwt.claims', v_c2, true);
  perform rate_session(v_b, 5, 3, 'ZZ private');
  begin
    update coach_profiles set rating_avg = 5 where user_id = v_coach;
    raise exception 'FAIL 23d: a coach wrote their own rating';
  exception when insufficient_privilege then null;
  end;
  perform set_config('request.jwt.claims', v_c3, true);
  if exists (select 1 from session_feedback) then raise exception 'FAIL 23e: a stranger reads private feedback'; end if;

  -- 24. Stopping: refused while a client still has sessions on a pack; a member profile is left behind.
  set local role service_role;
  update bookings set status = 'cancelled' where coach_id = v_coach and status in ('pending', 'confirmed');
  set local role authenticated;
  perform set_config('request.jwt.claims', v_c2, true);
  begin
    perform stop_coaching();
    raise exception 'FAIL 24: stopped with sessions still owed';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err not like '% client pack(s) still have sessions left%' then raise exception 'FAIL 24a: %', v_err; end if;
  end;
  set local role service_role;
  insert into coach_profiles (user_id, headline, bio, price_cents) values (v_x, 'ZZ', 'ZZ bio', 0);
  delete from partner_profiles where user_id = v_x;
  set local role authenticated;
  perform set_config('request.jwt.claims', v_c3, true);
  perform stop_coaching();
  if not exists (select 1 from partner_profiles where user_id = v_x and bio = 'ZZ bio') then raise exception 'FAIL 24b: left with no profile'; end if;

  -- 25. Partner sessions: no second invitation for the same time, no yes to one that has passed.
  insert into partner_sessions (proposer_id, partner_id, scheduled_for) values (v_x, v_me, v_day);
  begin
    insert into partner_sessions (proposer_id, partner_id, scheduled_for) values (v_x, v_me, v_day);
    raise exception 'FAIL 25: the same invitation twice';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err not like 'The two of you already have%' then raise exception 'FAIL 25a: %', v_err; end if;
  end;
  set local role service_role;
  update partner_sessions set scheduled_for = now() - interval '1 hour' where proposer_id = v_x returning id into v_b;
  set local role authenticated;
  perform set_config('request.jwt.claims', v_c1, true);
  if exists (select 1 from my_calendar() where id = v_b) then raise exception 'FAIL 25b: a lapsed invitation is still on the calendar'; end if;
  begin
    perform decide_partner_session(v_b, 'accepted');
    raise exception 'FAIL 25c: accepted an invitation that has passed';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err not like 'That time has already passed%' then raise exception 'FAIL 25d: %', v_err; end if;
  end;

  -- 26. A block or a suspension stops every way of booking.
  set local role service_role;
  insert into user_blocks (blocker_id, blocked_id) values (v_coach, v_me);
  set local role authenticated;
  begin
    perform create_booking_for_coach(v_coach, v_day + interval '8 days', 'ZZ', null, null);
    raise exception 'FAIL 26: booked by somebody the coach blocked';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err <> 'This coach is not available.' then raise exception 'FAIL 26a: %', v_err; end if;
  end;
  begin
    perform book_package_sessions(v_coach, v_pkg, jsonb_build_array(jsonb_build_object('at', v_day + interval '8 days')));
    raise exception 'FAIL 26b: a pack was spent by somebody the coach blocked';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err <> 'This coach is not available.' then raise exception 'FAIL 26c: %', v_err; end if;
  end;
  begin
    insert into appointment_requests (coach_id, client_id, kind)
    values (v_coach, v_me, (enum_range(null::appt_kind))[1]);
    raise exception 'FAIL 26d: a request from somebody the coach blocked';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err <> 'This coach is not available.' then raise exception 'FAIL 26e: %', v_err; end if;
  end;
  set local role service_role;
  delete from user_blocks where blocker_id = v_coach;
  update users set account_state = 'suspended', suspended_until = now() + interval '3 days' where id = v_coach;
  set local role authenticated;
  if exists (select 1 from coach_profiles where user_id = v_coach) then raise exception 'FAIL 26f: a suspended coach is still listed'; end if;
  begin
    perform create_booking_for_coach(v_coach, v_day + interval '8 days', 'ZZ', null, null);
    raise exception 'FAIL 26g: booked a suspended coach';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err <> 'This coach is not available.' then raise exception 'FAIL 26h: %', v_err; end if;
  end;
  perform set_config('request.jwt.claims', v_c2, true);
  if (select (state, suspended_until) from my_account_state()) is distinct from row('suspended'::text, now() + interval '3 days') then
    raise exception 'FAIL 26i: the suspended person is not told';
  end if;
  begin
    perform start_conversation(v_me);
    raise exception 'FAIL 26j: a suspended person started a conversation';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err <> 'signed-in app user required' then raise exception 'FAIL 26k: %', v_err; end if;
  end;
  update users set name = 'ZZ renamed' where id = v_coach;
  get diagnostics v_n = row_count;
  if v_n <> 0 then raise exception 'FAIL 26l: a suspended person renamed themselves'; end if;

  raise exception 'ALL FULFILMENT CHECKS PASSED';
end $$;
