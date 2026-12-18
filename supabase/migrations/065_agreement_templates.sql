-- 065: agreement templates, guarantor undertakings and tenancy notices.
--   • agreement_templates: a user's own edited copy of a standard template (the standards live in the backend,
--     services/agreementTemplates.ts). One copy per user per template; deleting it resets to the standard.
--   • guarantor_undertakings: a guarantor's promise to cover a tenant's unpaid rent and damage, up to a limit. The
--     landlord (or the tenant) prepares it, the landlord sends it, and the guarantor signs through a private link
--     (rentcreeb.com/g/<token>): guarantors usually have no RentCreeb account.
--   • tenancy_notices: formal notices served on a tenancy: notice to quit, 7 days' notice of the owner's intention to
--     recover possession, and the tenant's notice of intention to leave.
-- The backend uses the service role; RLS is on with no policies, so the tables are closed to direct client access.
-- Safe to run more than once.

create table if not exists agreement_templates (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references profiles(id) on delete cascade,
  template_key text not null,
  title text not null,
  clauses jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner_id, template_key)
);
alter table agreement_templates enable row level security;

create table if not exists guarantor_undertakings (
  id uuid primary key default gen_random_uuid(),
  tenancy_id uuid not null references tenancies(id) on delete cascade,
  landlord_id uuid not null references profiles(id),
  tenant_id uuid references profiles(id) on delete set null,
  created_by uuid not null references profiles(id),
  title text not null default 'Guarantor Undertaking',
  guarantor_name text not null,
  guarantor_phone text,
  guarantor_email text,
  guarantor_address text,
  guarantor_occupation text,
  guarantor_relationship text,
  liability_cap_kobo bigint check (liability_cap_kobo is null or liability_cap_kobo >= 0),
  fields jsonb not null default '{}',
  clauses jsonb not null,
  status text not null default 'draft' check (status in ('draft', 'sent', 'signed', 'declined', 'void')),
  public_token text unique,
  content_hash text,
  sent_at timestamptz,
  viewed_at timestamptz,
  guarantor_signature text,
  guarantor_signed_at timestamptz,
  guarantor_sign_meta jsonb,
  declined_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists guarantor_undertakings_tenancy_idx on guarantor_undertakings (tenancy_id, created_at desc);
alter table guarantor_undertakings enable row level security;

create table if not exists tenancy_notices (
  id uuid primary key default gen_random_uuid(),
  tenancy_id uuid not null references tenancies(id) on delete cascade,
  issuer_id uuid not null references profiles(id),
  recipient_id uuid references profiles(id) on delete set null,
  kind text not null check (kind in ('notice_to_quit', 'notice_recover_possession', 'tenant_notice')),
  title text not null,
  reason text,
  notice_days int,
  effective_on date,
  fields jsonb not null default '{}',
  clauses jsonb not null,
  content_hash text not null,
  served_at timestamptz not null default now(),
  acknowledged_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists tenancy_notices_tenancy_idx on tenancy_notices (tenancy_id, served_at desc);
alter table tenancy_notices enable row level security;
