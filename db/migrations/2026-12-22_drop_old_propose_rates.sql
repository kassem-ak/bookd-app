-- admin_propose_rates had two overloads: (uuid, jsonb, date) and
-- (uuid, jsonb, date, jsonb default '[]'). Any call with three arguments
-- matched both, so the older one could never run and a three-argument call
-- failed with "function admin_propose_rates(...) is not unique".
--
-- Dropping the old one loses nothing:
--   - the four-argument version does everything it did (same checks, same
--     proposal) and can also add new rate keys;
--   - every key the old one accepted (platform_margins) is in rate_keys, which
--     the new one checks against;
--   - the admin console always sends p_new_keys, so it already calls the new
--     one; nothing in the database calls either.
-- A three-argument call now reaches the four-argument version.
-- Run after 2026-12-22_last_working_admin.sql.

drop function if exists public.admin_propose_rates(uuid, jsonb, date);
