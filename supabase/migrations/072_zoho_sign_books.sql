-- 072: Zoho Sign (agreements sent for legally binding e-signature) and Zoho Books (RentCreeb's own income posted
-- as daily journals). Both connect like Zoho Meeting (070), as rows of integration_accounts. Safe to run more than once.
alter table integration_accounts drop constraint if exists integration_accounts_provider_check;
alter table integration_accounts add constraint integration_accounts_provider_check
  check (provider in ('zoho_meeting', 'zoho_sign', 'zoho_books'));

-- One row per document sent to Zoho Sign. The in-app signing stays; this is the optional legally binding route.
create table if not exists esign_requests (
  id uuid primary key default gen_random_uuid(),
  subject_type text not null check (subject_type in ('lease', 'agreement_doc')),
  subject_id uuid not null,
  provider_request_id text unique,
  status text not null default 'sent' check (status in ('sent', 'completed', 'declined', 'expired', 'recalled', 'failed')),
  signers jsonb not null default '[]'::jsonb,
  title text,
  created_by uuid references profiles(id) on delete set null,
  error text,
  last_checked_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists esign_requests_subject_idx on esign_requests (subject_type, subject_id, created_at desc);
create index if not exists esign_requests_open_idx on esign_requests (status) where status = 'sent';
alter table esign_requests enable row level security;

-- One journal per Lagos day posted to Zoho Books (never posted twice).
create table if not exists books_journals (
  day date primary key,
  journal_id text,
  status text not null default 'posted' check (status in ('posted', 'empty', 'failed')),
  totals jsonb not null default '{}'::jsonb,
  error text,
  posted_by uuid references profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table books_journals enable row level security;

notify pgrst, 'reload schema';
