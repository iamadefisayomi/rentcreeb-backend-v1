-- 050: Referral credits (master plan §19) and partner services (§18). Re-runnable.
--
-- Referrals are credit-first, not cash: when someone you referred makes their first real RentCreeb payment, you earn
-- boost credits (promo_credit_ledger, migration 047). Capped per month, never for yourself, and only once the referred
-- person is identity-verified. Partner services: a directory of vetted providers (moving, cleaning, internet, insurance,
-- legal, valuers…) with tracked enquiries. Partners are added by RentCreeb staff; nothing is pre-filled.

alter table profiles add column if not exists referral_code text;
create unique index if not exists profiles_referral_code_key on profiles (upper(referral_code)) where referral_code is not null;

create table if not exists referrals (
  id uuid primary key default gen_random_uuid(),
  referrer_id uuid not null references profiles(id) on delete cascade,
  referee_id uuid not null unique references profiles(id) on delete cascade,   -- a person can be referred once
  status text not null default 'pending' check (status in ('pending', 'rewarded', 'capped', 'rejected')),
  reward_credits int not null default 0,
  qualified_at timestamptz, note text,
  created_at timestamptz not null default now(),
  check (referrer_id <> referee_id)
);
create index if not exists referrals_referrer_idx on referrals (referrer_id, status, created_at desc);

create table if not exists partners (
  id uuid primary key default gen_random_uuid(),
  category text not null check (category in ('moving', 'cleaning', 'internet', 'insurance', 'legal', 'valuation', 'furniture', 'security', 'mortgage', 'other')),
  name text not null, description text, offer text,                 -- offer: e.g. "10% off for RentCreeb users"
  logo_url text, website text, phone text, email text,
  cities text[] not null default '{}',
  active boolean not null default true, sort_order int not null default 0,
  created_at timestamptz not null default now()
);
create table if not exists partner_leads (
  id uuid primary key default gen_random_uuid(),
  partner_id uuid not null references partners(id) on delete cascade,
  user_id uuid references profiles(id) on delete set null,
  note text, status text not null default 'new' check (status in ('new', 'sent', 'converted', 'closed')),
  created_at timestamptz not null default now()
);
create index if not exists partner_leads_partner_idx on partner_leads (partner_id, created_at desc);

alter table referrals enable row level security;
alter table partners enable row level security;
alter table partner_leads enable row level security;
