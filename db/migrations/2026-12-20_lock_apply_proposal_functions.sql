-- These seven carry out an APPROVED proposal and check nothing themselves: not
-- the caller, not that the proposal exists, not its votes. Only
-- apply_proposal() may call them, and that runs as the owner, so nobody else
-- needs EXECUTE. They were callable by anyone holding the public key, because
-- new functions in public are granted to anon and authenticated by default.
revoke execute on function
  public.apply_dev_admin_proposal(uuid),
  public.apply_payment_accounts_proposal(uuid),
  public.apply_payment_api_proposal(uuid),
  public.apply_payment_settings_proposal(uuid),
  public.apply_capital_allocation_proposal(uuid),
  public.apply_capital_return_proposal(uuid),
  public.apply_rates_proposal(uuid)
from public, anon, authenticated;

-- The cause: from here on a new function is closed until it is granted.
-- An RPC meant for members needs its own `grant execute ... to authenticated`.
alter default privileges for role postgres in schema public
  revoke execute on functions from anon, authenticated;
alter default privileges for role postgres
  revoke execute on functions from public;
