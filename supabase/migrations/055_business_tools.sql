-- 055 Business tools: email/SMS campaigns from users to people they have a real relationship with (opt-outs honoured,
-- SMS paid per message from the sender's wallet), accounting (manual journals, account mapping, export log, provider
-- connections switched off until keys exist), the role assistant's proposed actions, and bulk spreadsheet imports
-- (preview first, then commit; undo within 24 hours). Re-runnable. Money: SMS is debited before sending and failed
-- messages are credited back under unique references.

-- ───────── Campaigns ─────────
create table if not exists user_campaigns (
  id uuid primary key default gen_random_uuid(),
  sender_id uuid not null references profiles(id) on delete cascade,
  channel text not null check (channel in ('email', 'sms')),
  audience jsonb not null default '{}'::jsonb,          -- { source: tenants|leads|contacts|buyers|dev_leads|customers, filters... }
  subject text check (char_length(subject) <= 160),
  body text not null check (char_length(body) between 2 and 20000),
  status text not null default 'draft' check (status in ('draft', 'scheduled', 'sending', 'sent', 'cancelled', 'failed')),
  scheduled_at timestamptz,
  recipient_count int not null default 0, sent_count int not null default 0, failed_count int not null default 0, skipped_count int not null default 0,
  price_per_sms_kobo bigint, charged_kobo bigint not null default 0, refunded_kobo bigint not null default 0,
  created_at timestamptz not null default now(), sent_at timestamptz, updated_at timestamptz not null default now()
);
create index if not exists user_campaigns_sender_idx on user_campaigns (sender_id, created_at desc);
create index if not exists user_campaigns_due_idx on user_campaigns (scheduled_at) where status = 'scheduled';
alter table user_campaigns enable row level security;

create table if not exists campaign_recipients (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references user_campaigns(id) on delete cascade,
  user_id uuid references profiles(id) on delete set null,
  name text, email text, phone text,
  status text not null default 'queued' check (status in ('queued', 'sent', 'failed', 'skipped')),
  error text, sent_at timestamptz
);
create index if not exists campaign_recipients_campaign_idx on campaign_recipients (campaign_id, status);
alter table campaign_recipients enable row level security;

-- A person can stop messages from one sender (sender_id set) or from every RentCreeb user (sender_id null).
create table if not exists comm_optouts (
  id uuid primary key default gen_random_uuid(),
  sender_id uuid references profiles(id) on delete cascade,
  channel text not null check (channel in ('email', 'sms', 'all')),
  contact text not null,                                 -- lower-cased email or E.164 phone
  created_at timestamptz not null default now()
);
create unique index if not exists comm_optouts_one on comm_optouts (coalesce(sender_id, '00000000-0000-0000-0000-000000000000'::uuid), channel, contact);
alter table comm_optouts enable row level security;

-- ───────── Accounting ─────────
-- The journal is derived from source records (rent, income, expenses, fees, sales, jobs) so it always reconciles;
-- manual journals cover what isn't on RentCreeb. Account mapping lets people use their own chart codes on export.
create table if not exists manual_journals (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references profiles(id) on delete cascade,
  entry_date date not null, memo text not null check (char_length(memo) between 2 and 300),
  lines jsonb not null,                                  -- [{ account, debitKobo, creditKobo, propertyId?, projectId? }]
  reverses_id uuid references manual_journals(id) on delete set null,
  created_by uuid references profiles(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists manual_journals_owner_idx on manual_journals (owner_id, entry_date);
alter table manual_journals enable row level security;

create table if not exists account_mappings (
  owner_id uuid not null references profiles(id) on delete cascade,
  account text not null,                                 -- RentCreeb account key, e.g. income:rent
  external_code text not null check (char_length(external_code) <= 40),
  external_name text,
  primary key (owner_id, account)
);
alter table account_mappings enable row level security;

create table if not exists accounting_connections (
  owner_id uuid not null references profiles(id) on delete cascade,
  provider text not null check (provider in ('quickbooks', 'xero')),
  status text not null default 'disconnected' check (status in ('disconnected', 'connected', 'error')),
  tenant_ref text, token_ciphertext text, token_expires_at timestamptz,
  last_synced_at timestamptz, last_error text,
  created_at timestamptz not null default now(),
  primary key (owner_id, provider)
);
alter table accounting_connections enable row level security;

create table if not exists accounting_exports (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references profiles(id) on delete cascade,
  format text not null check (format in ('csv', 'xlsx', 'quickbooks', 'xero', 'sage')),
  period_from date not null, period_to date not null, lines int not null default 0,
  created_at timestamptz not null default now()
);
alter table accounting_exports enable row level security;

-- ───────── Assistant: proposed actions the person confirms ─────────
create table if not exists assistant_actions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references profiles(id) on delete cascade,
  kind text not null check (kind in ('create_task', 'send_rent_reminder', 'draft_campaign', 'follow_up_lead')),
  payload jsonb not null default '{}'::jsonb,
  summary text not null,
  status text not null default 'proposed' check (status in ('proposed', 'done', 'dismissed', 'expired', 'failed')),
  result jsonb, created_at timestamptz not null default now(), decided_at timestamptz
);
create index if not exists assistant_actions_user_idx on assistant_actions (user_id, created_at desc);
alter table assistant_actions enable row level security;

-- ───────── Bulk imports ─────────
create table if not exists import_jobs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references profiles(id) on delete cascade,
  kind text not null check (kind in ('properties', 'units', 'tenancies', 'dev_units', 'agent_inventory', 'leads', 'contacts', 'expenses')),
  file_name text, total_rows int not null default 0, created_rows int not null default 0, skipped_rows int not null default 0,
  created_ids jsonb not null default '[]'::jsonb,        -- [{ table, id }] so the import can be undone
  status text not null default 'committed' check (status in ('committed', 'undone', 'partial')),
  errors jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(), undone_at timestamptz
);
create index if not exists import_jobs_user_idx on import_jobs (user_id, created_at desc);
alter table import_jobs enable row level security;
