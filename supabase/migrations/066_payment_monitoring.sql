-- 066: payment monitoring and fraud review.
-- What Paystack told us about each payment (card type/bank/country, last 4 digits, payer IP, fees, gateway response),
-- a risk score with the reasons for it, staff review, and a log of every webhook Paystack sent.
-- Never stored: full card numbers (Paystack never sends them) and the reusable card authorization code (stripped in code).
-- Safe to re-run.

alter table payments add column if not exists gateway jsonb;
alter table payments add column if not exists fees_kobo bigint;
alter table payments add column if not exists risk_score int not null default 0;
alter table payments add column if not exists risk_flags text[] not null default '{}';
alter table payments add column if not exists reviewed_at timestamptz;
alter table payments add column if not exists reviewed_by uuid references profiles(id) on delete set null;
alter table payments add column if not exists review_outcome text check (review_outcome in ('cleared', 'fraud'));
alter table payments add column if not exists review_note text;

create index if not exists payments_risk_open_idx on payments (risk_score desc, created_at desc) where risk_score > 0 and reviewed_at is null;
create index if not exists payments_user_created_idx on payments (user_id, created_at desc);
-- Same card used by several accounts: looked up by a fingerprint (hash of BIN, last 4, expiry, bank), not the card itself.
create index if not exists payments_card_fp_idx on payments ((gateway->>'cardFp')) where gateway is not null;

create table if not exists payment_events (
  id uuid primary key default gen_random_uuid(),
  provider text not null default 'paystack',
  event text not null,
  reference text,
  signature_ok boolean not null,
  ip text,
  payload jsonb,
  outcome text,
  error text,
  received_at timestamptz not null default now()
);
create index if not exists payment_events_reference_idx on payment_events (reference);
create index if not exists payment_events_received_idx on payment_events (received_at desc);
alter table payment_events enable row level security; -- server only (service role); no policies
