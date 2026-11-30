-- RentKeepa: cancel, clear (start over) or complete a rent goal, without ever losing savings.
-- Cancel Goal ends the plan (contributions and reminders stop); the tenant chooses what happens to the saved money:
--   'wallet' → returned to their RentCreeb wallet (credited only when the transfer succeeds)
--   'keep'   → left on the cancelled goal; it can still be withdrawn later
-- The goal and its money return have separate statuses: a goal can be cancelled while its money is still moving.
-- Nothing is deleted: deposits, withdrawals and the cancellation stay in the history.

-- Goal statuses.
alter table rentsave_plans drop constraint if exists rentsave_plans_status_check;
alter table rentsave_plans add constraint rentsave_plans_status_check
  check (status in ('active', 'paused', 'completed', 'cancellation_pending', 'cancelled'));

alter table rentsave_plans
  add column if not exists cancelled_at timestamptz,
  add column if not exists cancel_reason text,
  add column if not exists funds_choice text check (funds_choice in ('wallet', 'keep')),
  add column if not exists funds_return_status text not null default 'not_requested'
    check (funds_return_status in ('not_requested', 'pending', 'successful', 'failed', 'reversed')),
  add column if not exists funds_return_kobo bigint,
  add column if not exists funds_return_ref text,
  add column if not exists funds_return_error text,
  add column if not exists completed_at timestamptz,  -- marked achieved (by reaching the target or by the tenant)
  add column if not exists cleared_at timestamptz;    -- last "clear progress (start over)"

-- Ledger: money returned to the wallet because a goal was cancelled.
alter table rentsave_entries drop constraint if exists rentsave_entries_kind_check;
alter table rentsave_entries add constraint rentsave_entries_kind_check
  check (kind in ('withdrawal', 'apply_to_rent', 'cancel_return', 'clear_return'));

-- A deposit that lands after cancellation (a card payment that was still processing) must not reopen or
-- "complete" a cancelled goal: only active / paused goals change status here.
create or replace function rentsave_add(p_plan uuid, p_amount bigint) returns void language plpgsql as $$
begin
  if p_amount is null or p_amount <= 0 then raise exception 'INVALID_AMOUNT'; end if;
  update rentsave_plans set saved_kobo = saved_kobo + p_amount,
    status = case when status in ('active', 'paused', 'completed') and saved_kobo + p_amount >= target_kobo then 'completed' else status end,
    updated_at = now()
   where id = p_plan;
end $$;

-- Return a cancelled goal's whole balance to the RentCreeb wallet in ONE transaction: the savings debit, the wallet
-- credit (unique reference: never twice) and the ledger entry all happen, or none do. Marks the return successful
-- and the goal cancelled. Returns the amount moved (0 when there was nothing to return).
create or replace function rentkeepa_cancel_return(p_plan uuid, p_user uuid, p_ref text) returns bigint
language plpgsql as $$
declare amt bigint;
begin
  select saved_kobo into amt from rentsave_plans
   where id = p_plan and tenant_id = p_user and status in ('cancellation_pending', 'cancelled') for update;
  if not found then raise exception 'PLAN_NOT_CANCELLABLE'; end if;
  if amt > 0 then
    update rentsave_plans set saved_kobo = 0, updated_at = now() where id = p_plan;
    if not wallet_credit(p_user, amt, 'rentkeepa_cancel_return', 'RentKeepa goal cancelled: savings returned', p_ref) then
      raise exception 'DUPLICATE_RETURN'; -- rolls the savings debit back too
    end if;
    insert into rentsave_entries(plan_id, user_id, kind, amount_kobo, reference, note)
      values (p_plan, p_user, 'cancel_return', amt, p_ref, 'Goal cancelled: savings returned to wallet');
  end if;
  update rentsave_plans set status = 'cancelled', cancelled_at = coalesce(cancelled_at, now()),
         funds_return_status = case when amt > 0 then 'successful' else funds_return_status end,
         funds_return_kobo = coalesce(funds_return_kobo, 0) + amt, funds_return_ref = p_ref, funds_return_error = null, updated_at = now()
   where id = p_plan;
  return amt;
end $$;

-- Clear progress (start over): the goal's savings go to the RentCreeb wallet (never erased) and its progress resets to
-- 0%; the goal itself stays active with the same target and dates, and its history is kept. One transaction.
create or replace function rentkeepa_clear(p_plan uuid, p_user uuid, p_ref text) returns bigint
language plpgsql as $$
declare amt bigint;
begin
  select saved_kobo into amt from rentsave_plans
   where id = p_plan and tenant_id = p_user and status in ('active', 'paused', 'completed') for update;
  if not found then raise exception 'PLAN_NOT_CLEARABLE'; end if;
  if amt > 0 then
    if not wallet_credit(p_user, amt, 'rentkeepa_clear_return', 'RentKeepa goal cleared: savings returned', p_ref) then
      raise exception 'DUPLICATE_RETURN';
    end if;
    insert into rentsave_entries(plan_id, user_id, kind, amount_kobo, reference, note)
      values (p_plan, p_user, 'clear_return', amt, p_ref, 'Progress cleared: savings returned to wallet');
  end if;
  update rentsave_plans set saved_kobo = 0, external_saved_kobo = 0, last_milestone = 0,
         status = case when status = 'paused' then 'paused' else 'active' end, completed_at = null, cleared_at = now(), updated_at = now()
   where id = p_plan;
  return amt;
end $$;

revoke execute on function public.rentkeepa_clear(uuid, uuid, text) from public, anon, authenticated;
revoke execute on function public.rentkeepa_cancel_return(uuid, uuid, text) from public, anon, authenticated;
revoke execute on function public.rentsave_add(uuid, bigint) from public, anon, authenticated;
