-- 054 Property OS: one shared property → building → unit model with a property-level authorisation engine, used by the
-- Landlord OS, Property Manager OS and Developer OS. Owners stay in control: managers and agents act only through
-- explicit, scoped, time-bound authorisations; money movements are ledgered; corrections are adjustments, never edits.
-- Developers get phases, units/plots with one authoritative status, atomic reservations, sales contracts, instalment
-- plans, buyer payments, construction milestones, allocation, handover and defects. Re-runnable.

-- ───────── Account types ─────────
create table if not exists landlord_profiles (
  user_id uuid primary key references profiles(id) on delete cascade,
  account_type text not null default 'owner' check (account_type in ('owner', 'representative', 'investor', 'organization', 'commercial')),
  company_name text, cac_number text, business_address text,
  emergency_name text, emergency_phone text,
  date_of_birth date, residential_address text,
  -- Automation settings (spec §24): reminder offsets, grace period, monthly statements.
  rent_grace_days int not null default 0 check (rent_grace_days between 0 and 60),
  emergency_limit_kobo bigint not null default 0 check (emergency_limit_kobo >= 0),   -- tenants can't commit landlord money above this
  preapproved_categories text[] not null default '{}',
  updated_at timestamptz not null default now(), created_at timestamptz not null default now()
);
alter table landlord_profiles enable row level security;

create table if not exists manager_profiles (
  user_id uuid primary key references profiles(id) on delete cascade,
  account_type text not null default 'independent' check (account_type in ('independent', 'company', 'estate', 'commercial', 'shortlet', 'portfolio')),
  display_name text, bio text check (char_length(bio) <= 2000), years_experience int,
  areas text[] not null default '{}', specializations text[] not null default '{}',
  services text[] not null default '{}', qualifications text, client_references text,
  public_slug text unique,
  professional_status text not null default 'none' check (professional_status in ('none', 'submitted', 'verified', 'rejected')),
  professional_note text,
  updated_at timestamptz not null default now(), created_at timestamptz not null default now()
);
alter table manager_profiles enable row level security;

-- Organisations reuse teams; their members get an organisation role (property manager / developer roles).
alter table teams drop constraint if exists teams_kind_check;
alter table teams add column if not exists kind text not null default 'team';
alter table teams add constraint teams_kind_check check (kind in ('team', 'agency', 'management', 'developer', 'landlord_org'));
alter table team_members add column if not exists org_role text;
alter table team_members add column if not exists property_ids uuid[];     -- null = all the organisation's properties; else only these
alter table team_members add column if not exists project_ids uuid[];      -- developers: null = all projects
alter table team_members add column if not exists approval_limit_kobo bigint; -- maker-checker: can approve expenses / discounts up to this

-- ───────── Portfolio → property → building → unit ─────────
create table if not exists property_portfolios (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references profiles(id) on delete cascade,   -- landlord or manager who organises it
  client_owner_id uuid references profiles(id) on delete set null,         -- managers: the owner this portfolio belongs to
  client_name text,                                                        -- owners not (yet) on RentCreeb
  name text not null check (char_length(name) between 2 and 120),
  created_at timestamptz not null default now()
);
alter table property_portfolios enable row level security;
alter table properties add column if not exists portfolio_id uuid references property_portfolios(id) on delete set null;
alter table properties add column if not exists listing_visibility text not null default 'public';
alter table properties drop constraint if exists properties_listing_visibility_check;
alter table properties add constraint properties_listing_visibility_check check (listing_visibility in ('public', 'private_link', 'invite_only', 'agent_only', 'hidden'));
alter table properties add column if not exists private_token text;
alter table properties add column if not exists tenant_requirements text;
alter table properties add column if not exists viewing_instructions text;
alter table properties add column if not exists acquisition_kobo bigint;      -- for investment performance (owner-only)
alter table properties add column if not exists estimated_value_kobo bigint;

create table if not exists property_buildings (
  id uuid primary key default gen_random_uuid(),
  property_id uuid not null references properties(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 80),
  floors int, position int not null default 0,
  created_at timestamptz not null default now(),
  unique (property_id, name)
);
alter table property_buildings enable row level security;
alter table units add column if not exists building_id uuid references property_buildings(id) on delete set null;
alter table units add column if not exists floor text;
alter table units add column if not exists bedrooms int;
alter table units add column if not exists vacant_since date;
alter table units add column if not exists notes text;
alter table units drop constraint if exists units_status_check;
alter table units add constraint units_status_check check (status in ('vacant', 'occupied', 'unavailable', 'reserved', 'under_maintenance'));

-- ───────── Authorisation engine: owners grant scoped, time-bound access ─────────
create table if not exists management_agreements (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid references profiles(id) on delete cascade,          -- null while the owner isn't on RentCreeb
  owner_name text, owner_email text, owner_phone text,
  manager_id uuid not null references profiles(id) on delete cascade,
  title text not null default 'Property management agreement',
  services text[] not null default '{}',
  fee_type text not null default 'pct_collected' check (fee_type in ('pct_collected', 'pct_due', 'fixed_monthly', 'fixed_annual', 'per_unit', 'none', 'custom')),
  fee_value numeric not null default 0 check (fee_value >= 0),     -- % or kobo depending on fee_type
  fee_on_service_charge boolean not null default false,
  fee_on_vacant boolean not null default false,
  leasing_commission_pct numeric,
  rent_collection boolean not null default false,
  spending_limit_kobo bigint not null default 0 check (spending_limit_kobo >= 0),
  reporting text not null default 'monthly' check (reporting in ('monthly', 'quarterly')),
  starts_on date not null default current_date, ends_on date,
  terms text, document_path text,
  status text not null default 'proposed' check (status in ('draft', 'proposed', 'active', 'ended', 'declined')),
  owner_accepted_at timestamptz, version int not null default 1, supersedes_id uuid references management_agreements(id) on delete set null,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create index if not exists management_agreements_mgr_idx on management_agreements (manager_id, status);
create index if not exists management_agreements_owner_idx on management_agreements (owner_id, status);
alter table management_agreements enable row level security;

create table if not exists property_authorizations (
  id uuid primary key default gen_random_uuid(),
  property_id uuid not null references properties(id) on delete cascade,
  owner_id uuid not null references profiles(id) on delete cascade,      -- the property's owner (grantor)
  grantee_id uuid not null references profiles(id) on delete cascade,
  role text not null check (role in ('manager', 'agent', 'finance', 'co_owner')),
  permissions text[] not null default '{}',
  unit_ids uuid[],                                                         -- null = whole property
  spending_limit_kobo bigint not null default 0,
  commission_pct numeric, commission_fixed_kobo bigint,                   -- agents
  agreement_id uuid references management_agreements(id) on delete set null,
  requested_by text not null default 'owner' check (requested_by in ('owner', 'grantee')),
  evidence_path text,                                                      -- signed authorisation, when requested by the grantee
  starts_on date not null default current_date, expires_on date,
  status text not null default 'pending' check (status in ('pending', 'active', 'suspended', 'revoked', 'expired', 'declined')),
  note text, decided_at timestamptz, revoked_at timestamptz, revoke_reason text,
  created_at timestamptz not null default now()
);
create unique index if not exists property_auth_one_live on property_authorizations (property_id, grantee_id, role) where status in ('pending', 'active', 'suspended');
create index if not exists property_auth_grantee_idx on property_authorizations (grantee_id, status);
alter table property_authorizations enable row level security;

create table if not exists property_audit_logs (
  id uuid primary key default gen_random_uuid(),
  property_id uuid references properties(id) on delete cascade,
  project_id uuid,
  actor_id uuid references profiles(id) on delete set null,
  action text not null, details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists property_audit_prop_idx on property_audit_logs (property_id, created_at desc);
create index if not exists property_audit_project_idx on property_audit_logs (project_id, created_at desc) where project_id is not null;
alter table property_audit_logs enable row level security;

-- ───────── Money: income, expenses (maker-checker), rent confirmations, owner statements ─────────
create table if not exists property_expenses (
  id uuid primary key default gen_random_uuid(),
  property_id uuid not null references properties(id) on delete cascade,
  unit_id uuid references units(id) on delete set null,
  recorded_by uuid not null references profiles(id) on delete cascade,
  category text not null check (category in ('maintenance', 'repairs', 'cleaning', 'security', 'utilities', 'management_fee', 'agent_commission', 'insurance',
    'tax', 'renovation', 'mortgage', 'capex', 'legal', 'marketing', 'other')),
  classification text not null default 'operating' check (classification in ('operating', 'capital', 'financing', 'tax')),
  amount_kobo bigint not null check (amount_kobo > 0),
  incurred_on date not null default current_date,
  vendor text, description text, receipt_path text, job_id uuid,
  status text not null default 'recorded' check (status in ('recorded', 'pending_approval', 'approved', 'rejected', 'void')),
  approved_by uuid references profiles(id) on delete set null, approved_at timestamptz, decision_note text,
  adjusts_id uuid references property_expenses(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists property_expenses_prop_idx on property_expenses (property_id, incurred_on desc);
alter table property_expenses enable row level security;

create table if not exists property_income (
  id uuid primary key default gen_random_uuid(),
  property_id uuid not null references properties(id) on delete cascade,
  unit_id uuid references units(id) on delete set null,
  recorded_by uuid not null references profiles(id) on delete cascade,
  kind text not null check (kind in ('service_charge', 'parking', 'shortlet', 'deposit', 'other')),
  amount_kobo bigint not null check (amount_kobo <> 0),
  received_on date not null default current_date,
  source text not null default 'direct' check (source in ('rentcreeb', 'direct', 'manual')),
  reference text, note text, adjusts_id uuid references property_income(id) on delete set null,
  created_at timestamptz not null default now()
);
alter table property_income enable row level security;

-- Offline rent records are not "verified" until the tenant confirms; corrections are adjustment rows.
alter table rent_payments add column if not exists confirmation text not null default 'gateway';
alter table rent_payments drop constraint if exists rent_payments_confirmation_check;
alter table rent_payments add constraint rent_payments_confirmation_check check (confirmation in ('gateway', 'unconfirmed', 'tenant_confirmed', 'disputed', 'adjustment'));
alter table rent_payments add column if not exists recorded_by uuid references profiles(id) on delete set null;
alter table rent_payments add column if not exists proof_path text;
alter table rent_payments add column if not exists dispute_reason text;
alter table rent_payments add column if not exists owner_credit_kobo bigint;     -- remittance split when a manager collects
alter table rent_payments add column if not exists manager_fee_kobo bigint;

create table if not exists owner_statements (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid references profiles(id) on delete cascade,
  manager_id uuid references profiles(id) on delete set null,
  period text not null check (period ~ '^\d{4}-\d{2}$'),
  property_ids uuid[] not null default '{}',
  totals jsonb not null default '{}'::jsonb,           -- { rentExpected, rentCollected, outstanding, expenses, managementFee, agentCommission, net }
  lines jsonb not null default '[]'::jsonb,
  status text not null default 'draft' check (status in ('draft', 'sent', 'acknowledged', 'disputed')),
  note text, dispute_note text,
  generated_by uuid references profiles(id) on delete set null,
  sent_at timestamptz, acknowledged_at timestamptz,
  created_at timestamptz not null default now()
);
create unique index if not exists owner_statements_one on owner_statements (coalesce(owner_id, '00000000-0000-0000-0000-000000000000'::uuid), coalesce(manager_id, '00000000-0000-0000-0000-000000000000'::uuid), period);
alter table owner_statements enable row level security;

-- ───────── Operations: tasks, inspections, assets ─────────
create table if not exists ops_tasks (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references profiles(id) on delete cascade,
  property_id uuid references properties(id) on delete cascade,
  unit_id uuid references units(id) on delete set null,
  project_id uuid,
  title text not null check (char_length(title) between 2 and 200),
  category text not null default 'other' check (category in ('rent_followup', 'onboarding', 'renewal', 'inspection', 'maintenance', 'vendor_payment', 'owner_report',
    'vacancy', 'document', 'utility', 'estate', 'sales', 'construction', 'handover', 'other')),
  priority text not null default 'normal' check (priority in ('low', 'normal', 'high', 'urgent')),
  status text not null default 'todo' check (status in ('todo', 'in_progress', 'awaiting_approval', 'blocked', 'done', 'cancelled')),
  assignee_id uuid references profiles(id) on delete set null,
  due_on date, recurring text not null default 'none' check (recurring in ('none', 'weekly', 'monthly', 'quarterly', 'yearly')),
  source text not null default 'manual', source_ref text,
  notes text, completed_at timestamptz,
  created_by uuid references profiles(id) on delete set null,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create index if not exists ops_tasks_ws_idx on ops_tasks (workspace_id, status, due_on);
create unique index if not exists ops_tasks_auto_once on ops_tasks (workspace_id, source_ref) where source = 'auto' and status not in ('done', 'cancelled');
alter table ops_tasks enable row level security;

create table if not exists property_inspections (
  id uuid primary key default gen_random_uuid(),
  property_id uuid not null references properties(id) on delete cascade,
  unit_id uuid references units(id) on delete set null,
  kind text not null check (kind in ('initial', 'routine', 'maintenance', 'safety', 'pre_renewal', 'turnover', 'common_area')),
  scheduled_on date not null, inspector_id uuid references profiles(id) on delete set null,
  status text not null default 'scheduled' check (status in ('scheduled', 'completed', 'cancelled', 'missed')),
  items jsonb not null default '[]'::jsonb,           -- [{ area, condition, note, photos[] }]
  findings text, recommended text, estimated_cost_kobo bigint, follow_up_on date,
  repeat_every text not null default 'none' check (repeat_every in ('none', 'monthly', 'quarterly', 'six_months', 'yearly')),
  completed_at timestamptz, created_by uuid references profiles(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists property_inspections_prop_idx on property_inspections (property_id, scheduled_on desc);
alter table property_inspections enable row level security;

create table if not exists property_assets (
  id uuid primary key default gen_random_uuid(),
  property_id uuid not null references properties(id) on delete cascade,
  name text not null, kind text not null default 'other' check (kind in ('generator', 'borehole', 'water_treatment', 'elevator', 'pump', 'ac', 'fire_safety', 'security', 'solar', 'gate', 'appliance', 'other')),
  serial text, installed_on date, warranty_until date,
  service_every_days int check (service_every_days is null or service_every_days between 7 and 730),
  last_serviced_on date, vendor text, notes text,
  created_at timestamptz not null default now()
);
alter table property_assets enable row level security;

create table if not exists vendors (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references profiles(id) on delete cascade,
  name text not null, category text not null default 'general',
  phone text, email text, artisan_id uuid references profiles(id) on delete set null,
  areas text[] not null default '{}', notes text,
  status text not null default 'active' check (status in ('active', 'suspended')),
  created_at timestamptz not null default now()
);
alter table vendors enable row level security;

-- ───────── Developer OS ─────────
alter table dev_projects add column if not exists reference text;
alter table dev_projects add column if not exists lifecycle text not null default 'launched';
alter table dev_projects drop constraint if exists dev_projects_lifecycle_check;
alter table dev_projects add constraint dev_projects_lifecycle_check check (lifecycle in ('concept', 'land_acquisition', 'approvals', 'pre_launch', 'launched', 'under_construction',
  'partially_completed', 'completed', 'sold_out', 'suspended', 'cancelled', 'archived'));
alter table dev_projects add column if not exists verification_status text not null default 'none';
alter table dev_projects drop constraint if exists dev_projects_verification_status_check;
alter table dev_projects add constraint dev_projects_verification_status_check check (verification_status in ('none', 'submitted', 'authorized', 'verified', 'rejected'));
alter table dev_projects add column if not exists verification_note text;
alter table dev_projects add column if not exists reservation_hours int not null default 72 check (reservation_hours between 1 and 720);
alter table dev_projects add column if not exists reservation_mode text not null default 'instant';
alter table dev_projects drop constraint if exists dev_projects_reservation_mode_check;
alter table dev_projects add constraint dev_projects_reservation_mode_check check (reservation_mode in ('instant', 'sales_approval', 'finance_approval'));
alter table dev_projects add column if not exists reservation_fee_kobo bigint not null default 0;
alter table dev_projects add column if not exists refund_policy text;
alter table dev_projects add column if not exists site_visit_capacity int not null default 20;
alter table dev_projects add column if not exists frozen_reservations boolean not null default false;   -- admin control: no new reservations
alter table dev_projects add column if not exists total_land_sqm numeric;

create table if not exists dev_phases (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references dev_projects(id) on delete cascade,
  name text not null, position int not null default 0,
  status text not null default 'planned' check (status in ('planned', 'selling', 'under_construction', 'completed')),
  expected_completion date,
  unique (project_id, name)
);
alter table dev_phases enable row level security;

create table if not exists dev_units (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references dev_projects(id) on delete cascade,
  phase_id uuid references dev_phases(id) on delete set null,
  unit_type_id uuid references dev_unit_types(id) on delete set null,
  kind text not null default 'unit' check (kind in ('unit', 'plot')),
  unit_no text not null, block text, floor text, sector text,
  bedrooms int, bathrooms int, size_sqm numeric, plot_width_m numeric, plot_length_m numeric, land_use text,
  price_kobo bigint not null check (price_kobo > 0),
  features text[] not null default '{}', specification text,
  status text not null default 'available' check (status in ('draft', 'available', 'reserved', 'offer', 'contract_pending', 'sold', 'handed_over', 'unavailable', 'withdrawn')),
  construction_status text not null default 'not_started' check (construction_status in ('not_started', 'under_construction', 'completed')),
  agent_ids uuid[] not null default '{}',
  position int not null default 0,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique (project_id, unit_no)
);
create index if not exists dev_units_project_idx on dev_units (project_id, status);
alter table dev_units enable row level security;

create table if not exists dev_price_history (
  id uuid primary key default gen_random_uuid(),
  unit_id uuid not null references dev_units(id) on delete cascade,
  old_kobo bigint not null, new_kobo bigint not null, reason text,
  changed_by uuid references profiles(id) on delete set null, approved_by uuid references profiles(id) on delete set null,
  created_at timestamptz not null default now()
);
alter table dev_price_history enable row level security;

create table if not exists dev_reservations (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references dev_projects(id) on delete cascade,
  unit_id uuid not null references dev_units(id) on delete cascade,
  buyer_id uuid references profiles(id) on delete set null,
  buyer_name text not null, buyer_phone text, buyer_email text,
  lead_id uuid references dev_leads(id) on delete set null,
  agent_id uuid references profiles(id) on delete set null,
  fee_kobo bigint not null default 0 check (fee_kobo >= 0),
  status text not null default 'awaiting_payment' check (status in ('pending_approval', 'awaiting_payment', 'reserved', 'expired', 'cancelled', 'converted', 'disputed')),
  expires_at timestamptz not null,
  payment_id uuid, refund_terms text,
  created_by uuid references profiles(id) on delete set null, approved_by uuid references profiles(id) on delete set null,
  cancel_reason text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
-- One unit, one live reservation: enforced by the database, not the screen.
create unique index if not exists dev_reservations_one_live on dev_reservations (unit_id) where status in ('pending_approval', 'awaiting_payment', 'reserved', 'disputed');
alter table dev_reservations enable row level security;

create table if not exists dev_sales (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references dev_projects(id) on delete cascade,
  unit_id uuid not null references dev_units(id) on delete restrict,
  reservation_id uuid references dev_reservations(id) on delete set null,
  buyer_id uuid references profiles(id) on delete set null,
  buyer_name text not null, buyer_phone text, buyer_email text,
  list_price_kobo bigint not null, discount_kobo bigint not null default 0 check (discount_kobo >= 0),
  discount_status text not null default 'none' check (discount_status in ('none', 'pending', 'approved', 'rejected')),
  discount_approved_by uuid references profiles(id) on delete set null,
  contract_value_kobo bigint not null check (contract_value_kobo > 0),
  status text not null default 'offer' check (status in ('offer', 'approved', 'contract_pending', 'active', 'completed', 'cancelled', 'disputed')),
  offer_expires_at timestamptz,
  contract_path text, buyer_signed_at timestamptz, developer_signed_at timestamptz, contract_version int not null default 1,
  agent_id uuid references profiles(id) on delete set null, commission_pct numeric, commission_status text not null default 'none',
  allocation_status text not null default 'pending' check (allocation_status in ('pending', 'allocated', 'confirmed', 'amendment_requested', 'completed', 'cancelled')),
  allocation_letter_path text, allocated_at timestamptz,
  handover_status text not null default 'not_ready' check (handover_status in ('not_ready', 'ready', 'inspection_scheduled', 'inspected', 'handed_over')),
  handover_inspection_at timestamptz, handed_over_at timestamptz, handover_ack_at timestamptz, handover_report jsonb,
  warranty_until date,
  created_by uuid references profiles(id) on delete set null,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create unique index if not exists dev_sales_one_live on dev_sales (unit_id) where status not in ('cancelled');
create index if not exists dev_sales_buyer_idx on dev_sales (buyer_id);
alter table dev_sales enable row level security;

create table if not exists dev_installments (
  id uuid primary key default gen_random_uuid(),
  sale_id uuid not null references dev_sales(id) on delete cascade,
  position int not null default 0, label text not null,
  due_on date not null, amount_kobo bigint not null check (amount_kobo > 0), paid_kobo bigint not null default 0 check (paid_kobo >= 0),
  status text not null default 'due' check (status in ('due', 'partially_paid', 'paid', 'overdue', 'waived')),
  version int not null default 1,
  created_at timestamptz not null default now()
);
create index if not exists dev_installments_sale_idx on dev_installments (sale_id, position);
alter table dev_installments enable row level security;

create table if not exists dev_buyer_payments (
  id uuid primary key default gen_random_uuid(),
  sale_id uuid references dev_sales(id) on delete cascade,
  reservation_id uuid references dev_reservations(id) on delete cascade,
  installment_id uuid references dev_installments(id) on delete set null,
  amount_kobo bigint not null check (amount_kobo <> 0),
  source text not null check (source in ('rentcreeb', 'offline', 'adjustment')),
  status text not null default 'confirmed' check (status in ('pending_confirmation', 'confirmed', 'disputed', 'reversed')),
  payment_id uuid, reference text, proof_path text, note text,
  recorded_by uuid references profiles(id) on delete set null, confirmed_at timestamptz,
  created_at timestamptz not null default now()
);
create unique index if not exists dev_buyer_payments_gateway on dev_buyer_payments (payment_id) where payment_id is not null;
alter table dev_buyer_payments enable row level security;

create table if not exists dev_milestones (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references dev_projects(id) on delete cascade,
  phase_id uuid references dev_phases(id) on delete set null,
  stage text not null, title text not null, position int not null default 0,
  planned_on date, revised_on date, completed_on date,
  pct int not null default 0 check (pct between 0 and 100),
  status text not null default 'planned' check (status in ('planned', 'in_progress', 'completed', 'delayed')),
  notes text, images text[] not null default '{}',
  published boolean not null default false,
  independently_verified boolean not null default false, verifier_note text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
alter table dev_milestones enable row level security;
alter table dev_project_updates add column if not exists milestone_id uuid references dev_milestones(id) on delete set null;
alter table dev_project_updates add column if not exists internal boolean not null default false;

create table if not exists dev_defects (
  id uuid primary key default gen_random_uuid(),
  sale_id uuid not null references dev_sales(id) on delete cascade,
  reported_by uuid references profiles(id) on delete set null,
  category text not null check (category in ('structural', 'electrical', 'plumbing', 'waterproofing', 'finishing', 'doors_windows', 'appliances', 'fixtures', 'common_area', 'other')),
  description text not null, photos text[] not null default '{}',
  status text not null default 'reported' check (status in ('reported', 'reviewing', 'scheduled', 'fixed', 'confirmed', 'disputed', 'closed')),
  under_warranty boolean not null default true, scheduled_on date, resolution text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
alter table dev_defects enable row level security;

create table if not exists dev_project_expenses (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references dev_projects(id) on delete cascade,
  category text not null check (category in ('land', 'construction', 'materials', 'labour', 'professional', 'approvals', 'infrastructure', 'marketing', 'commission', 'legal', 'admin', 'financing', 'other')),
  amount_kobo bigint not null check (amount_kobo > 0), committed boolean not null default false, paid boolean not null default true,
  vendor text, incurred_on date not null default current_date, note text, receipt_path text,
  recorded_by uuid references profiles(id) on delete set null,
  created_at timestamptz not null default now()
);
alter table dev_project_expenses enable row level security;

create table if not exists dev_project_documents (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references dev_projects(id) on delete cascade,
  kind text not null check (kind in ('title', 'deed', 'c_of_o', 'survey', 'approval', 'permit', 'jv_agreement', 'landowner_authorization', 'sales_mandate', 'drawing', 'contract', 'insurance', 'brochure', 'other')),
  title text not null, storage_path text not null,
  status text not null default 'uploaded' check (status in ('uploaded', 'reviewed', 'needs_correction', 'authority_approved')),
  public boolean not null default false, expires_on date, review_note text,
  uploaded_by uuid references profiles(id) on delete set null,
  created_at timestamptz not null default now()
);
alter table dev_project_documents enable row level security;

create table if not exists dev_site_visits (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references dev_projects(id) on delete cascade,
  lead_id uuid references dev_leads(id) on delete set null,
  visitor_id uuid references profiles(id) on delete set null,
  visitor_name text not null, visitor_phone text,
  kind text not null default 'buyer' check (kind in ('buyer', 'investor', 'agent', 'progress', 'pre_handover', 'defect', 'handover')),
  visit_on date not null, slot text,
  status text not null default 'requested' check (status in ('requested', 'confirmed', 'checked_in', 'completed', 'no_show', 'cancelled')),
  ref text not null, assigned_to uuid references profiles(id) on delete set null,
  checked_in_at timestamptz, feedback text, safety_ack boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists dev_site_visits_day on dev_site_visits (project_id, visit_on);
alter table dev_site_visits enable row level security;

-- Payment purposes and escrow kinds for collect-and-remit.
alter table payments drop constraint if exists payments_purpose_check;
do $$ declare p text[]; begin
  select coalesce(array_agg(distinct purpose), '{}') into p from payments;
  execute format('alter table payments add constraint payments_purpose_check check (purpose = any (%L::text[]))',
    (select array_agg(distinct x) from unnest(p || array['inspection','subscription','rent','rentsave','job_escrow','job_topup','bill','utility','wallet_topup','nin_verification','shortlet','promotion','commission','dev_reservation','dev_installment']::text[]) x));
end $$;
alter table payments add column if not exists dev_reservation_id uuid references dev_reservations(id) on delete set null;
alter table payments add column if not exists dev_installment_id uuid references dev_installments(id) on delete set null;
alter table escrows drop constraint if exists escrows_kind_check;
do $$ declare k text[]; begin
  select coalesce(array_agg(distinct kind), '{}') into k from escrows;
  execute format('alter table escrows add constraint escrows_kind_check check (kind = any (%L::text[]))',
    (select array_agg(distinct x) from unnest(k || array['inspection','job','shortlet','commission','dev_reservation']::text[]) x));
end $$;

-- ───────── Plans: the spec's landlord, manager and developer prices (yearly = 10 months) ─────────
update subscription_plans set name = 'Free', price_kobo = 0, yearly_price_kobo = 0, limits = limits - 'properties' || '{"units":2,"seats":1,"analyticsMonths":3}'::jsonb,
  features = array['Up to 2 units','Listings, tenant records and rent tracking','Basic reports'] where code = 'landlord_free';
update subscription_plans set name = 'Starter', price_kobo = 250000, yearly_price_kobo = 2500000, limits = limits - 'properties' || '{"units":5,"seats":1,"extraUnitKobo":20000}'::jsonb,
  features = array['Up to 5 units','Limited digital agreements','Basic maintenance','Limited agent collaboration'] where code = 'landlord_starter';
update subscription_plans set name = 'Growth', price_kobo = 500000, yearly_price_kobo = 5000000, limits = limits - 'properties' || '{"units":15,"seats":2,"extraUnitKobo":20000}'::jsonb,
  features = array['Up to 15 units','Agreements and maintenance','Limited manager delegation','Standard reports','2 team accounts'] where code = 'landlord_growth';
update subscription_plans set name = 'Professional', price_kobo = 1000000, yearly_price_kobo = 10000000, limits = limits - 'properties' || '{"units":40,"seats":5,"extraUnitKobo":20000}'::jsonb,
  features = array['Up to 40 units','Advanced maintenance','Manager delegation','Advanced reports and analytics','Shortlet tools','5 team accounts','Priority support'] where code = 'landlord_professional';
update subscription_plans set name = 'Portfolio', price_kobo = 2000000, yearly_price_kobo = 20000000, limits = limits - 'properties' || '{"units":100,"seats":10,"extraUnitKobo":20000}'::jsonb,
  features = array['Up to 100 units','Advanced delegation','Portfolio analytics','10 team accounts','Priority support'] where code = 'landlord_portfolio';

update subscription_plans set name = 'Free', price_kobo = 0, yearly_price_kobo = 0, limits = limits || '{"units":3,"owners":1,"seats":1}'::jsonb,
  features = array['3 managed units','1 owner','Basic tenants, rent and tasks'] where code = 'manager_free';
update subscription_plans set name = 'Starter', price_kobo = 500000, yearly_price_kobo = 5000000, limits = limits || '{"units":10,"owners":3,"seats":2,"extraUnitKobo":30000}'::jsonb,
  features = array['10 managed units','3 owners','Basic owner statements','2 team members'] where code = 'manager_starter';
update subscription_plans set name = 'Professional', price_kobo = 1000000, yearly_price_kobo = 10000000, limits = limits || '{"units":30,"owners":10,"seats":5,"extraUnitKobo":30000}'::jsonb,
  features = array['30 managed units','10 owners','Owner statements','Maintenance and tasks','5 team members','Priority support'] where code = 'manager_growth';
update subscription_plans set name = 'Business', price_kobo = 2000000, yearly_price_kobo = 20000000, limits = limits || '{"units":100,"owners":30,"seats":15,"extraUnitKobo":30000}'::jsonb,
  features = array['100 managed units','30 owners','Advanced statements and reports','Estate and shortlet operations','15 team members'] where code = 'manager_pro';

update subscription_plans set name = 'Free', price_kobo = 0, yearly_price_kobo = 0, limits = limits || '{"projects":1,"units":5,"seats":1}'::jsonb,
  features = array['1 project','5 units','Basic landing page and leads'] where code = 'developer_free';
update subscription_plans set name = 'Starter', price_kobo = 1000000, yearly_price_kobo = 10000000, limits = limits || '{"projects":2,"units":20,"seats":2,"extraUnitKobo":20000}'::jsonb,
  features = array['2 projects','20 units','Basic pipeline, reservations and payment plans','2 team accounts'] where code = 'developer_starter';
update subscription_plans set name = 'Growth', price_kobo = 2000000, yearly_price_kobo = 20000000, limits = limits || '{"projects":5,"units":75,"seats":5,"extraUnitKobo":20000}'::jsonb,
  features = array['5 projects','75 units','Agent network','Buyer portal and construction updates','Bulk inventory import','5 team accounts'] where code = 'developer_growth';
update subscription_plans set name = 'Professional', price_kobo = 4000000, yearly_price_kobo = 40000000, limits = limits || '{"projects":15,"units":250,"seats":15,"extraUnitKobo":20000}'::jsonb,
  features = array['15 projects','250 units','Advanced pipeline and payment plans','Advanced construction tracking','15 team accounts','Priority support'] where code = 'developer_pro';
