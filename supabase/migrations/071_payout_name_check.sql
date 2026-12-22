-- 071: payout account name check. Paystack tells us whose name a bank account is in; when that doesn't match the
-- person's verified (NIN) name, the account is saved but withdrawals wait for staff to approve it.
-- Existing accounts are treated as approved. Safe to run more than once.
alter table bank_accounts add column if not exists name_check text not null default 'unchecked'
  check (name_check in ('match', 'mismatch', 'unchecked'));
alter table bank_accounts add column if not exists review_status text not null default 'approved'
  check (review_status in ('approved', 'pending', 'rejected'));
alter table bank_accounts add column if not exists verified_name text;
alter table bank_accounts add column if not exists reviewed_by uuid references profiles(id) on delete set null;
alter table bank_accounts add column if not exists reviewed_at timestamptz;
alter table bank_accounts add column if not exists review_note text;
create index if not exists bank_accounts_review_idx on bank_accounts (review_status) where review_status <> 'approved';

notify pgrst, 'reload schema';
