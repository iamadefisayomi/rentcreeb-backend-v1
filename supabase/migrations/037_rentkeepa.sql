-- RentKeepa (Phase 1 "Core RentKeepa" of the product definition): rent goals, flexible savings plans, readiness,
-- withdrawals and a full savings history. Internal names keep the old `rentsave` prefix on purpose (spec §17:
-- user-facing text says RentKeepa; identifiers are not renamed without a migration decision).

-- ── Rent goal details on a plan ──
alter table rentsave_plans
  add column if not exists rent_kobo bigint,                              -- the rent itself (target = rent + extras)
  add column if not exists rent_frequency text not null default 'annual'
    check (rent_frequency in ('annual', 'biannual', 'quarterly', 'monthly', 'other')),
  add column if not exists external_saved_kobo bigint not null default 0  -- saved elsewhere before starting; counts towards readiness, not withdrawable
    check (external_saved_kobo >= 0),
  add column if not exists extras_kobo bigint not null default 0          -- moving costs, agency/legal fees, deposit, emergencies
    check (extras_kobo >= 0),
  add column if not exists extras_note text,
  add column if not exists interval_days int                              -- for frequency = 'custom'
    check (interval_days is null or interval_days between 2 and 90),
  add column if not exists reminders_enabled boolean not null default true,
  add column if not exists last_milestone int not null default 0,          -- 0, 25, 50, 75, 100 (celebrated once each)
  add column if not exists last_reminder_on date,
  add column if not exists last_behind_notice_on date,
  add column if not exists last_countdown_days int,
  add column if not exists updated_at timestamptz not null default now();

-- Flexible ("whenever I have money") and custom recurring plans.
alter table rentsave_plans drop constraint if exists rentsave_plans_frequency_check;
alter table rentsave_plans add constraint rentsave_plans_frequency_check
  check (frequency in ('daily', 'weekly', 'monthly', 'custom', 'flexible'));

-- Old plans: the target was the rent.
update rentsave_plans set rent_kobo = target_kobo where rent_kobo is null;

-- ── Movements that are not Paystack deposits (deposits live in `payments` with purpose 'rentsave') ──
create table if not exists rentsave_entries (
  id uuid primary key default gen_random_uuid(),
  plan_id uuid not null references rentsave_plans(id) on delete cascade,
  user_id uuid not null references profiles(id) on delete cascade,
  kind text not null check (kind in ('withdrawal', 'apply_to_rent')),
  amount_kobo bigint not null check (amount_kobo > 0),
  status text not null default 'success' check (status in ('pending', 'success', 'failed', 'reversed', 'cancelled')),
  reference text not null unique,
  note text,
  created_at timestamptz not null default now()
);
create index if not exists rentsave_entries_plan_idx on rentsave_entries(plan_id, created_at desc);
alter table rentsave_entries enable row level security; -- only the API (service role) reads/writes it

-- ── Withdraw savings to the tenant's RentCreeb wallet, atomically ──
create or replace function rentsave_withdraw(p_plan uuid, p_user uuid, p_amount bigint, p_ref text) returns void
language plpgsql as $$
begin
  if p_amount is null or p_amount <= 0 then raise exception 'INVALID_AMOUNT'; end if;
  update rentsave_plans
     set saved_kobo = saved_kobo - p_amount,
         status = case when status = 'completed' then 'active' else status end,
         updated_at = now()
   where id = p_plan and tenant_id = p_user and saved_kobo >= p_amount;
  if not found then raise exception 'INSUFFICIENT_SAVINGS'; end if;
  if not wallet_credit(p_user, p_amount, 'rentkeepa_withdrawal', 'RentKeepa withdrawal', p_ref) then
    raise exception 'DUPLICATE_WITHDRAWAL'; -- rolls the savings debit back too
  end if;
  insert into rentsave_entries(plan_id, user_id, kind, amount_kobo, reference) values (p_plan, p_user, 'withdrawal', p_amount, p_ref);
end $$;

-- Keep a record when savings are applied to rent (the debit itself stays in rentsave_debit).
create or replace function rentsave_record(p_plan uuid, p_user uuid, p_kind text, p_amount bigint, p_ref text, p_note text) returns void
language sql as $$
  insert into rentsave_entries(plan_id, user_id, kind, amount_kobo, reference, note) values (p_plan, p_user, p_kind, p_amount, p_ref, p_note)
  on conflict (reference) do nothing;
$$;

do $$
declare f text;
begin
  foreach f in array array['rentsave_withdraw(uuid, uuid, bigint, text)', 'rentsave_record(uuid, uuid, text, bigint, text, text)'] loop
    execute format('revoke execute on function public.%s from public, anon, authenticated', f);
  end loop;
end $$;
