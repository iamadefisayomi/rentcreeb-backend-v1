-- 053 Tenant OS: the tenant's whole housing journey on top of the existing tenancy, rent, maintenance, utilities and
-- RentKeepa tables. Adds: reusable tenant profile + references, rental applications (consented, document access
-- logged), lease signing by upload as well as in-app (with an audit trail), deposits, move-out and deposit
-- reconciliation (deductions need a reason and evidence), households / joint tenants, estate announcements, shared
-- facilities and visitor passes, inspection reschedule + feedback, maintenance responsibility, saved utility accounts,
-- complaints with case references, challenges to rental records, moving checklists, and tenant plans (created OFF).
-- Re-runnable. Money is never moved by this migration: deposits are recorded, not held.

-- ───────── Tenant profile (reusable for applications) ─────────
create table if not exists tenant_profiles (
  user_id uuid primary key references profiles(id) on delete cascade,
  segment text not null default 'individual' check (segment in ('individual', 'family', 'corporate', 'student', 'diaspora')),
  date_of_birth date,
  occupation text check (char_length(occupation) <= 120),
  employer text check (char_length(employer) <= 160),
  employment_type text check (employment_type in ('employed', 'self_employed', 'student', 'unemployed', 'retired', 'corporate')),
  monthly_income_kobo bigint check (monthly_income_kobo is null or monthly_income_kobo >= 0),   -- private: never shown to agents
  household_size int check (household_size is null or household_size between 1 and 30),
  move_in_date date,
  preferred_duration_months int check (preferred_duration_months is null or preferred_duration_months between 1 and 120),
  preferred_language text,
  current_address text check (char_length(current_address) <= 300),
  emergency_name text, emergency_phone text, emergency_relation text,
  company_name text,                                   -- corporate tenants
  preferences jsonb not null default '{}'::jsonb,      -- { budgetMaxKobo, areas[], bedrooms, amenities[], commute, rejected[] }
  forwarding_address text check (char_length(forwarding_address) <= 300),
  completed_at timestamptz,
  updated_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
alter table tenant_profiles enable row level security;

create table if not exists tenant_references (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references profiles(id) on delete cascade,
  kind text not null check (kind in ('landlord', 'employer', 'personal', 'guarantor')),
  name text not null check (char_length(name) between 2 and 120),
  phone text, email text, relationship text,
  property_address text,
  referee_id uuid references profiles(id) on delete set null,     -- a RentCreeb landlord, when known
  tenancy_id uuid references tenancies(id) on delete set null,    -- a RentCreeb tenancy, when known
  status text not null default 'listed' check (status in ('listed', 'requested', 'provided', 'declined')),
  comment text check (char_length(comment) <= 1000),
  provided_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists tenant_references_tenant_idx on tenant_references (tenant_id);
create index if not exists tenant_references_referee_idx on tenant_references (referee_id) where status = 'requested';
alter table tenant_references enable row level security;

-- Supporting documents for applications live in user_documents (private storage).
alter table user_documents drop constraint if exists user_documents_category_check;
alter table user_documents add constraint user_documents_category_check
  check (category in ('lease', 'id', 'receipt', 'utility', 'letter', 'other', 'cac', 'license', 'agreement', 'certificate',
                      'employment_letter', 'proof_of_income', 'bank_statement', 'reference', 'guarantor'));
alter table user_documents add column if not exists retain_until date;

-- ───────── Rental applications ─────────
create table if not exists rental_applications (
  id uuid primary key default gen_random_uuid(),
  property_id uuid not null references properties(id) on delete cascade,
  owner_id uuid not null references profiles(id) on delete cascade,        -- the listing's owner (landlord/agent/manager)
  tenant_id uuid not null references profiles(id) on delete cascade,
  status text not null default 'draft' check (status in ('draft', 'submitted', 'under_review', 'info_requested', 'approved', 'rejected',
                                                          'withdrawn', 'expired', 'offer_accepted', 'offer_declined')),
  move_in_date date, duration_months int, household_size int,
  message text check (char_length(message) <= 1500),
  snapshot jsonb not null default '{}'::jsonb,        -- the profile as it was at submission (income excluded)
  document_ids uuid[] not null default '{}',          -- user_documents the tenant chose to share with THIS application
  requested_docs text[] not null default '{}',        -- categories the owner asked for
  consent_at timestamptz, consent_text text,
  info_request text, decision_note text,
  decided_by uuid references profiles(id) on delete set null, decided_at timestamptz,
  offer_terms jsonb,                                  -- { rentKobo, frequency, startDate, durationMonths, fees: {...} }
  tenancy_id uuid references tenancies(id) on delete set null,
  submitted_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists rental_applications_one_open on rental_applications (tenant_id, property_id)
  where status in ('draft', 'submitted', 'under_review', 'info_requested', 'approved');
create index if not exists rental_applications_owner_idx on rental_applications (owner_id, status, created_at desc);
create index if not exists rental_applications_tenant_idx on rental_applications (tenant_id, created_at desc);
alter table rental_applications enable row level security;

create table if not exists application_events (
  id uuid primary key default gen_random_uuid(),
  application_id uuid not null references rental_applications(id) on delete cascade,
  actor_id uuid references profiles(id) on delete set null,
  kind text not null,                                 -- submitted / viewed / info_requested / docs_added / approved / rejected / ...
  body text,
  created_at timestamptz not null default now()
);
create index if not exists application_events_app_idx on application_events (application_id, created_at);
alter table application_events enable row level security;

-- Who opened which private document, and why. Tenants can see this log for their own documents.
create table if not exists document_access_log (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null references user_documents(id) on delete cascade,
  owner_id uuid not null references profiles(id) on delete cascade,
  accessed_by uuid references profiles(id) on delete set null,
  purpose text not null,                              -- application / admin_review / tenancy
  application_id uuid references rental_applications(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists document_access_owner_idx on document_access_log (owner_id, created_at desc);
alter table document_access_log enable row level security;

-- ───────── Leases: upload a signed copy as well as signing in-app; signing audit ─────────
alter table lease_agreements add column if not exists sign_method text not null default 'in_app';
alter table lease_agreements drop constraint if exists lease_agreements_sign_method_check;
alter table lease_agreements add constraint lease_agreements_sign_method_check check (sign_method in ('in_app', 'upload'));
alter table lease_agreements add column if not exists signed_copy_path text;
alter table lease_agreements add column if not exists signed_copy_by uuid references profiles(id) on delete set null;
alter table lease_agreements add column if not exists signed_copy_at timestamptz;
alter table lease_agreements add column if not exists signed_copy_confirmed_at timestamptz;   -- the other party confirms the upload
alter table lease_agreements add column if not exists tenant_sign_meta jsonb;                -- { ip, userAgent, hash }
alter table lease_agreements add column if not exists landlord_sign_meta jsonb;
alter table lease_agreements add column if not exists version int not null default 1;
alter table lease_agreements add column if not exists supersedes_id uuid references lease_agreements(id) on delete set null;

-- ───────── Tenancies: deposit, lease reminders, move-out ─────────
alter table tenancies add column if not exists deposit_kobo bigint not null default 0;
alter table tenancies add column if not exists deposit_held_by text not null default 'landlord';
alter table tenancies add column if not exists service_charge_kobo bigint not null default 0;
alter table tenancies add column if not exists lease_reminder_days int[] not null default '{90,60,30,14,7}';
alter table tenancies add column if not exists lease_reminders_sent int[] not null default '{}';
alter table tenancies add column if not exists vacate_notice_at timestamptz;
alter table tenancies add column if not exists vacate_on date;
alter table tenancies add column if not exists move_out_status text not null default 'none';
alter table tenancies drop constraint if exists tenancies_move_out_status_check;
alter table tenancies add constraint tenancies_move_out_status_check
  check (move_out_status in ('none', 'notice_given', 'inspection_scheduled', 'inspection_done', 'reconciling', 'completed'));
alter table tenancies add column if not exists move_out_inspection_at timestamptz;
alter table tenancies add column if not exists forwarding_address text;
alter table tenancies add column if not exists completed_at timestamptz;
alter table tenancies add column if not exists application_id uuid references rental_applications(id) on delete set null;

-- Household members and joint tenants. Only joint tenants with can_sign may change or end the tenancy.
create table if not exists tenancy_members (
  id uuid primary key default gen_random_uuid(),
  tenancy_id uuid not null references tenancies(id) on delete cascade,
  invited_by uuid not null references profiles(id) on delete cascade,
  user_id uuid references profiles(id) on delete cascade,
  invite_email text, invite_phone text,
  name text not null check (char_length(name) between 2 and 120),
  relation text,
  kind text not null default 'household' check (kind in ('household', 'joint_tenant')),
  permissions text[] not null default '{view_property,announcements}',
  can_sign boolean not null default false,
  status text not null default 'invited' check (status in ('invited', 'active', 'removed')),
  created_at timestamptz not null default now(),
  constraint tenancy_members_who check (user_id is not null or invite_email is not null or invite_phone is not null)
);
create unique index if not exists tenancy_members_one on tenancy_members (tenancy_id, user_id) where user_id is not null and status <> 'removed';
create index if not exists tenancy_members_user_idx on tenancy_members (user_id) where status = 'active';
create index if not exists tenancy_members_email_idx on tenancy_members (lower(invite_email)) where status = 'invited';
alter table tenancy_members enable row level security;

-- Deposit reconciliation: every deduction carries a reason, an amount and (for damage) evidence.
create table if not exists deposit_reconciliations (
  id uuid primary key default gen_random_uuid(),
  tenancy_id uuid not null references tenancies(id) on delete cascade,
  landlord_id uuid not null references profiles(id) on delete cascade,
  tenant_id uuid not null references profiles(id) on delete cascade,
  deposit_kobo bigint not null check (deposit_kobo >= 0),
  deductions jsonb not null default '[]'::jsonb,      -- [{ reason, amountKobo, evidence: [private paths] }]
  deductions_kobo bigint not null default 0 check (deductions_kobo >= 0),
  refund_kobo bigint not null default 0 check (refund_kobo >= 0),
  status text not null default 'proposed' check (status in ('proposed', 'accepted', 'disputed', 'refunded', 'resolved')),
  tenant_response text, dispute_reason text,
  refund_reference text, refund_evidence_path text, refunded_at timestamptz, tenant_confirmed_at timestamptz,
  resolution text, resolved_by uuid references profiles(id) on delete set null, resolved_at timestamptz,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  constraint deposit_recon_sum check (deductions_kobo + refund_kobo = deposit_kobo)
);
create unique index if not exists deposit_recon_one_open on deposit_reconciliations (tenancy_id) where status in ('proposed', 'disputed', 'accepted');
alter table deposit_reconciliations enable row level security;

-- ───────── Complaints / cases ─────────
create sequence if not exists support_case_seq start 10001;
create table if not exists support_cases (
  id uuid primary key default gen_random_uuid(),
  ref text not null unique default ('RC-CASE-' || nextval('support_case_seq')),
  complainant_id uuid not null references profiles(id) on delete cascade,
  category text not null check (category in ('landlord_misconduct', 'agent_misconduct', 'artisan_misconduct', 'payment', 'refund', 'incorrect_listing',
    'misrepresentation', 'access', 'maintenance_negligence', 'harassment', 'fraud', 'privacy', 'utility', 'inspection', 'deposit', 'record_challenge', 'other')),
  subject_type text check (subject_type in ('user', 'property', 'tenancy', 'job', 'booking', 'payment', 'utility_order', 'application', 'deposit', 'shortlet')),
  subject_id uuid,
  against_user_id uuid references profiles(id) on delete set null,
  title text not null check (char_length(title) between 4 and 160),
  description text not null check (char_length(description) between 10 and 4000),
  evidence text[] not null default '{}',               -- private storage paths
  urgent boolean not null default false,
  status text not null default 'open' check (status in ('open', 'assigned', 'investigating', 'awaiting_info', 'resolved', 'appealed', 'closed')),
  assigned_to uuid references profiles(id) on delete set null,
  resolution text, resolved_at timestamptz,
  appeal_reason text, appealed_at timestamptz,
  closed_at timestamptz,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create index if not exists support_cases_complainant_idx on support_cases (complainant_id, created_at desc);
create index if not exists support_cases_status_idx on support_cases (status, created_at);
alter table support_cases enable row level security;
create table if not exists case_events (
  id uuid primary key default gen_random_uuid(),
  case_id uuid not null references support_cases(id) on delete cascade,
  actor_id uuid references profiles(id) on delete set null,
  kind text not null,                                   -- created / note / evidence / status / assigned / resolution / appeal
  body text, internal boolean not null default false,   -- internal notes are admin-only
  created_at timestamptz not null default now()
);
create index if not exists case_events_case_idx on case_events (case_id, created_at);
alter table case_events enable row level security;

-- Tenants can challenge a record about them (late payment, deduction, reference). Resolved by an admin.
create table if not exists record_challenges (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references profiles(id) on delete cascade,
  record_type text not null check (record_type in ('rent_payment', 'deposit', 'reference', 'condition_report', 'review', 'other')),
  record_id uuid,
  reason text not null check (char_length(reason) between 10 and 2000),
  status text not null default 'open' check (status in ('open', 'upheld', 'corrected', 'rejected')),
  resolution text, resolved_by uuid references profiles(id) on delete set null, resolved_at timestamptz,
  created_at timestamptz not null default now()
);
alter table record_challenges enable row level security;

-- ───────── Estate community ─────────
create table if not exists estate_announcements (
  id uuid primary key default gen_random_uuid(),
  property_id uuid not null references properties(id) on delete cascade,
  author_id uuid not null references profiles(id) on delete cascade,
  kind text not null default 'general' check (kind in ('general', 'water', 'electricity', 'waste', 'security', 'maintenance', 'rules', 'emergency')),
  title text not null check (char_length(title) between 3 and 140),
  body text not null check (char_length(body) between 3 and 3000),
  pinned boolean not null default false,
  expires_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists estate_announcements_prop_idx on estate_announcements (property_id, created_at desc);
alter table estate_announcements enable row level security;

create table if not exists estate_facilities (
  id uuid primary key default gen_random_uuid(),
  property_id uuid not null references properties(id) on delete cascade,
  owner_id uuid not null references profiles(id) on delete cascade,
  name text not null check (char_length(name) between 2 and 80),
  kind text not null default 'other' check (kind in ('pool', 'gym', 'hall', 'meeting_room', 'parking', 'sports', 'workspace', 'other')),
  rules text, opens text default '07:00', closes text default '21:00',
  max_hours int not null default 2 check (max_hours between 1 and 24),
  active boolean not null default true,
  created_at timestamptz not null default now()
);
alter table estate_facilities enable row level security;
create extension if not exists btree_gist;
create table if not exists facility_bookings (
  id uuid primary key default gen_random_uuid(),
  facility_id uuid not null references estate_facilities(id) on delete cascade,
  user_id uuid not null references profiles(id) on delete cascade,
  tenancy_id uuid references tenancies(id) on delete set null,
  starts_at timestamptz not null, ends_at timestamptz not null,
  status text not null default 'booked' check (status in ('booked', 'cancelled')),
  created_at timestamptz not null default now(),
  constraint facility_booking_order check (ends_at > starts_at)
);
do $$ begin
  alter table facility_bookings add constraint facility_no_overlap exclude using gist
    (facility_id with =, tstzrange(starts_at, ends_at) with &&) where (status = 'booked');
exception when duplicate_object or duplicate_table then null; end $$;
alter table facility_bookings enable row level security;

create table if not exists visitor_passes (
  id uuid primary key default gen_random_uuid(),
  tenancy_id uuid not null references tenancies(id) on delete cascade,
  host_id uuid not null references profiles(id) on delete cascade,
  visitor_name text not null check (char_length(visitor_name) between 2 and 120),
  visitor_phone text,
  expected_at timestamptz not null,
  code text not null,
  status text not null default 'active' check (status in ('active', 'used', 'cancelled', 'expired')),
  checked_in_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists visitor_passes_tenancy_idx on visitor_passes (tenancy_id, expected_at desc);
alter table visitor_passes enable row level security;

-- ───────── Inspections: reschedule proposals and tenant feedback ─────────
alter table bookings add column if not exists reschedule_proposed_at timestamptz;
alter table bookings add column if not exists reschedule_by uuid references profiles(id) on delete set null;
alter table bookings add column if not exists reschedule_note text;
alter table bookings add column if not exists feedback_rating int;
alter table bookings drop constraint if exists bookings_feedback_rating_check;
alter table bookings add constraint bookings_feedback_rating_check check (feedback_rating is null or feedback_rating between 1 and 5);
alter table bookings add column if not exists feedback_text text;
alter table bookings add column if not exists feedback_at timestamptz;

-- ───────── Maintenance: who is expected to pay, preferred visit times, who reported it ─────────
alter table maintenance_requests add column if not exists responsibility text;
alter table maintenance_requests drop constraint if exists maintenance_requests_responsibility_check;
alter table maintenance_requests add constraint maintenance_requests_responsibility_check
  check (responsibility is null or responsibility in ('landlord', 'tenant_damage', 'shared', 'improvement', 'emergency'));
alter table maintenance_requests add column if not exists preferred_times text;
alter table maintenance_requests add column if not exists reported_by uuid references profiles(id) on delete set null;

-- ───────── Saved utility accounts (own or explicitly assigned only) ─────────
create table if not exists tenant_utility_accounts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references profiles(id) on delete cascade,
  tenancy_id uuid references tenancies(id) on delete set null,
  category text not null check (category in ('electricity', 'water', 'internet', 'tv', 'waste', 'gas')),
  provider text not null,                                -- e.g. ikeja-electric
  account_number text not null check (char_length(account_number) between 4 and 40),
  meter_type text check (meter_type in ('prepaid', 'postpaid')),
  label text,
  verified_name text, verified_at timestamptz,
  is_default boolean not null default false,
  created_at timestamptz not null default now()
);
create unique index if not exists tenant_utility_accounts_one on tenant_utility_accounts (user_id, category, provider, account_number);
alter table tenant_utility_accounts enable row level security;

-- ───────── Moving checklists ─────────
create table if not exists move_checklists (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references profiles(id) on delete cascade,
  tenancy_id uuid references tenancies(id) on delete cascade,
  kind text not null check (kind in ('move_in', 'move_out')),
  done jsonb not null default '{}'::jsonb,               -- { itemKey: ISO date done }
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create unique index if not exists move_checklists_one on move_checklists (user_id, coalesce(tenancy_id, '00000000-0000-0000-0000-000000000000'::uuid), kind);
alter table move_checklists enable row level security;

-- ───────── Tenant plans: created but OFF (active = false). Essentials are always free. ─────────
alter table subscription_plans drop constraint if exists subscription_plans_audience_check;
alter table subscription_plans add constraint subscription_plans_audience_check
  check (audience in ('agent', 'landlord', 'manager', 'developer', 'investor', 'host', 'artisan', 'tenant'));
insert into subscription_plans (code, audience, name, price_kobo, yearly_price_kobo, interval_days, listing_limit, analytics, priority_support,
                                description, sort_order, limits, features, commission_pct, contact_sales, active)
values
  ('tenant_free', 'tenant', 'Tenant Free', 0, 0, 30, 0, 'basic', false, 'Everything you need to find, rent and manage your home', 80,
    '{"alerts":3,"vaultMb":50}', array['Search, saved listings and inspections','Applications and rental records','Rent payments, receipts and maintenance'], null, false, true),
  ('tenant_plus', 'tenant', 'Tenant Plus', 100000, 1000000, 30, 0, 'full', false, 'Advanced alerts, affordability tools and a bigger document vault', 81,
    '{"alerts":20,"vaultMb":500}', array['Instant alerts on 20 saved searches','Affordability and move-in planner','500 MB document vault','Rental analytics'], null, false, false),
  ('tenant_premium', 'tenant', 'Tenant Premium', 200000, 2000000, 30, 0, 'full', true, 'Everything in Plus with household tools, moving benefits and premium support', 82,
    '{"alerts":50,"vaultMb":2000}', array['Everything in Tenant Plus','Household management','Moving assistance benefits','Premium support'], null, false, false),
  ('tenant_corporate', 'tenant', 'Corporate Tenant', 0, 0, 30, 0, 'full', true, 'Multi-occupant accommodation, central billing and reporting', 83,
    '{"alerts":100,"vaultMb":10000}', array['Many occupants','Central billing','Reporting'], null, true, false)
on conflict (code) do nothing;
