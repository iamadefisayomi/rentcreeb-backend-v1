-- 051: Artisan marketplace (artisan spec §1–§30). Re-runnable.
--
--   • Anyone signed in can hire: customer job requests (no property needed), direct requests to one artisan.
--   • Service taxonomy with safety-critical (high-risk) services that need admin-reviewed professional verification.
--   • Artisan account types, business profile, coverage, availability, account status and restricted categories.
--   • Service listings, credentials (certificates / licences / insurance, with expiry), performance levels (earned).
--   • Quotations v2 (line kinds, milestones, warranty, scope, validity, drafts, views, customer counter-offers),
--     quote templates, variation orders, progress updates, check-in, pause/resume, reschedule requests, saved jobs.
--   • Invoices with unique numbers, disputes with evidence and appeals, digital workmanship warranties and claims,
--     detailed reviews, customer CRM notes, team roles + technician assignment, tools, materials, maintenance contracts.
--   • Artisan Academy (courses, progress, completion certificates), awards.
--   • Paid artisan plans switched on (Pro ₦2,000, Business ₦5,000); artisan promotion products.
-- The backend degrades softly before this runs (new queries are wrapped).

-- ───────── Service taxonomy ─────────
create table if not exists service_categories (
  code text primary key,
  parent_code text references service_categories(code) on delete cascade,
  name text not null,
  high_risk boolean not null default false,
  pricing_hint text,
  sort_order int not null default 0,
  active boolean not null default true
);
insert into service_categories (code, parent_code, name, high_risk, sort_order) values
  ('plumbing', null, 'Plumbing', false, 1), ('electrical', null, 'Electrical', true, 2), ('carpentry', null, 'Carpentry', false, 3),
  ('painting', null, 'Painting', false, 4), ('tiling', null, 'Tiling', false, 5), ('ac', null, 'Air conditioning', false, 6),
  ('cleaning', null, 'Cleaning', false, 7), ('generator', null, 'Generator services', false, 8), ('solar', null, 'Solar and inverter', true, 9),
  ('roofing', null, 'Roofing', false, 10), ('masonry', null, 'Masonry', true, 11), ('pest', null, 'Pest control', false, 12),
  ('security', null, 'Security systems', false, 13), ('tech', null, 'Internet and technology', false, 14), ('glass', null, 'Glass and aluminium', false, 15),
  ('moving', null, 'Moving services', false, 16), ('landscaping', null, 'Landscaping', false, 17), ('facility', null, 'Facility maintenance', false, 18),
  ('appliance', null, 'Appliance repairs', false, 19), ('upholstery', null, 'Upholstery', false, 20), ('gas', null, 'Gas systems', true, 21)
on conflict (code) do nothing;
insert into service_categories (code, parent_code, name, high_risk, sort_order) values
  ('plumbing.pipes', 'plumbing', 'Pipe repairs', false, 1), ('plumbing.leaks', 'plumbing', 'Leak detection', false, 2), ('plumbing.bathroom', 'plumbing', 'Bathroom installation', false, 3),
  ('plumbing.drainage', 'plumbing', 'Drainage', false, 4), ('plumbing.heaters', 'plumbing', 'Water heaters', false, 5), ('plumbing.borehole', 'plumbing', 'Borehole plumbing', false, 6),
  ('electrical.wiring', 'electrical', 'Wiring', true, 1), ('electrical.rewiring', 'electrical', 'Rewiring', true, 2), ('electrical.faults', 'electrical', 'Fault diagnosis', false, 3),
  ('electrical.sockets', 'electrical', 'Sockets and switches', false, 4), ('electrical.lighting', 'electrical', 'Lighting', false, 5), ('electrical.boards', 'electrical', 'Distribution boards', true, 6),
  ('electrical.generator', 'electrical', 'Generator connections', true, 7),
  ('carpentry.furniture', 'carpentry', 'Furniture repairs', false, 1), ('carpentry.cabinets', 'carpentry', 'Cabinetry and kitchen cabinets', false, 2), ('carpentry.doors', 'carpentry', 'Doors and wardrobes', false, 3),
  ('painting.interior', 'painting', 'Interior painting', false, 1), ('painting.exterior', 'painting', 'Exterior painting', false, 2), ('painting.finishing', 'painting', 'Wall finishing and decorative', false, 3),
  ('tiling.floor', 'tiling', 'Floor tiles', false, 1), ('tiling.wall', 'tiling', 'Wall tiles', false, 2), ('tiling.stone', 'tiling', 'Marble and granite', false, 3), ('tiling.screed', 'tiling', 'Screeding', false, 4),
  ('ac.install', 'ac', 'Installation', false, 1), ('ac.service', 'ac', 'Servicing and gas refill', false, 2), ('ac.repair', 'ac', 'Repairs', false, 3), ('ac.hvac', 'ac', 'HVAC systems', true, 4),
  ('cleaning.home', 'cleaning', 'Residential cleaning', false, 1), ('cleaning.deep', 'cleaning', 'Deep cleaning', false, 2), ('cleaning.construction', 'cleaning', 'Post-construction cleaning', false, 3), ('cleaning.office', 'cleaning', 'Office cleaning', false, 4),
  ('generator.repair', 'generator', 'Generator repair', false, 1), ('generator.service', 'generator', 'Generator servicing', false, 2), ('generator.install', 'generator', 'Generator installation', true, 3),
  ('solar.install', 'solar', 'Solar installation', true, 1), ('solar.inverter', 'solar', 'Inverter repairs', false, 2), ('solar.batteries', 'solar', 'Batteries', false, 3), ('solar.audit', 'solar', 'Energy audits', false, 4),
  ('roofing.repair', 'roofing', 'Roof repairs', false, 1), ('roofing.waterproof', 'roofing', 'Waterproofing', false, 2), ('roofing.ceiling', 'roofing', 'Ceiling repairs', false, 3),
  ('masonry.block', 'masonry', 'Blockwork', true, 1), ('masonry.plaster', 'masonry', 'Plastering', false, 2), ('masonry.structural', 'masonry', 'Structural repairs', true, 3), ('masonry.concrete', 'masonry', 'Concrete work', true, 4),
  ('pest.fumigation', 'pest', 'Fumigation', false, 1), ('pest.termite', 'pest', 'Termite treatment', false, 2), ('pest.rodent', 'pest', 'Rodent control', false, 3),
  ('security.cctv', 'security', 'CCTV', false, 1), ('security.alarms', 'security', 'Alarms', false, 2), ('security.locks', 'security', 'Smart locks', false, 3), ('security.access', 'security', 'Access control', false, 4),
  ('tech.router', 'tech', 'Router installation', false, 1), ('tech.network', 'tech', 'Networking', false, 2), ('tech.smarthome', 'tech', 'Smart home devices', false, 3),
  ('glass.windows', 'glass', 'Windows and doors', false, 1), ('glass.partitions', 'glass', 'Partitions and shower screens', false, 2),
  ('moving.relocation', 'moving', 'Relocation', false, 1), ('moving.furniture', 'moving', 'Furniture moving', false, 2), ('moving.packing', 'moving', 'Packing', false, 3),
  ('landscaping.garden', 'landscaping', 'Gardening', false, 1), ('landscaping.lawn', 'landscaping', 'Lawn maintenance', false, 2), ('landscaping.design', 'landscaping', 'Outdoor design', false, 3),
  ('facility.preventive', 'facility', 'Preventive maintenance', false, 1), ('facility.inspections', 'facility', 'Inspections', false, 2), ('facility.building', 'facility', 'Building maintenance', false, 3),
  ('appliance.washer', 'appliance', 'Washing machines', false, 1), ('appliance.fridge', 'appliance', 'Refrigerators', false, 2), ('appliance.cooker', 'appliance', 'Cookers', false, 3), ('appliance.tv', 'appliance', 'Televisions', false, 4),
  ('upholstery.sofa', 'upholstery', 'Sofa repairs', false, 1), ('upholstery.furniture', 'upholstery', 'Furniture upholstery', false, 2), ('upholstery.mattress', 'upholstery', 'Mattress cleaning', false, 3),
  ('gas.install', 'gas', 'Gas installation', true, 1), ('gas.repair', 'gas', 'Gas leak repair', true, 2)
on conflict (code) do nothing;

-- ───────── Artisan profile: account type, business, coverage, status ─────────
alter table artisan_profiles add column if not exists account_type text not null default 'individual';
alter table artisan_profiles drop constraint if exists artisan_profiles_account_type_check;
alter table artisan_profiles add constraint artisan_profiles_account_type_check check (account_type in ('individual', 'business', 'contractor', 'specialist'));
alter table artisan_profiles add column if not exists business_name text;
alter table artisan_profiles add column if not exists business_reg_no text;
alter table artisan_profiles add column if not exists business_address text;
alter table artisan_profiles add column if not exists logo_url text;
alter table artisan_profiles add column if not exists business_phone text;
alter table artisan_profiles add column if not exists business_email text;
alter table artisan_profiles add column if not exists years_operating int;
alter table artisan_profiles add column if not exists employees_count int;
alter table artisan_profiles add column if not exists website text;
alter table artisan_profiles add column if not exists socials jsonb not null default '{}';
alter table artisan_profiles add column if not exists languages text[] not null default '{}';
alter table artisan_profiles add column if not exists tools text[] not null default '{}';
alter table artisan_profiles add column if not exists date_of_birth date;
alter table artisan_profiles add column if not exists emergency_contact_name text;   -- private, never public
alter table artisan_profiles add column if not exists emergency_contact_phone text;  -- private, never public
alter table artisan_profiles add column if not exists categories text[] not null default '{}'; -- service_categories codes
alter table artisan_profiles add column if not exists coverage_lgas text[] not null default '{}';
alter table artisan_profiles add column if not exists max_travel_km int;
alter table artisan_profiles add column if not exists travel_outside boolean not null default false;
alter table artisan_profiles add column if not exists travel_fee_kobo bigint not null default 0;
alter table artisan_profiles add column if not exists emergency_service boolean not null default false;
alter table artisan_profiles add column if not exists base_lat double precision;
alter table artisan_profiles add column if not exists base_lng double precision;
alter table artisan_profiles add column if not exists availability_status text not null default 'available';
alter table artisan_profiles drop constraint if exists artisan_profiles_availability_status_check;
alter table artisan_profiles add constraint artisan_profiles_availability_status_check check (availability_status in ('available', 'busy', 'unavailable'));
alter table artisan_profiles add column if not exists working_hours jsonb not null default '{}';  -- {"mon":["08:00","18:00"], ...}
alter table artisan_profiles add column if not exists max_daily_jobs int;
alter table artisan_profiles add column if not exists min_job_kobo bigint not null default 0;
alter table artisan_profiles add column if not exists bookings_paused boolean not null default false;
alter table artisan_profiles add column if not exists warranty_policy text;
alter table artisan_profiles add column if not exists public_slug text;
create unique index if not exists artisan_profiles_slug_idx on artisan_profiles (lower(public_slug)) where public_slug is not null;
alter table artisan_profiles add column if not exists portfolio_public boolean not null default true;
alter table artisan_profiles add column if not exists professional_status text not null default 'none';
alter table artisan_profiles drop constraint if exists artisan_profiles_professional_status_check;
alter table artisan_profiles add constraint artisan_profiles_professional_status_check check (professional_status in ('none', 'submitted', 'verified', 'rejected'));
alter table artisan_profiles add column if not exists professional_categories text[] not null default '{}'; -- categories cleared for high-risk work
alter table artisan_profiles add column if not exists professional_note text;
alter table artisan_profiles add column if not exists professional_verified_at timestamptz;
alter table artisan_profiles add column if not exists account_status text not null default 'active';
alter table artisan_profiles drop constraint if exists artisan_profiles_account_status_check;
alter table artisan_profiles add constraint artisan_profiles_account_status_check check (account_status in ('active', 'restricted', 'under_review', 'suspended'));
alter table artisan_profiles add column if not exists account_status_reason text;
alter table artisan_profiles add column if not exists restricted_categories text[] not null default '{}';
alter table artisan_profiles add column if not exists level text not null default 'none';
alter table artisan_profiles drop constraint if exists artisan_profiles_level_check;
alter table artisan_profiles add constraint artisan_profiles_level_check check (level in ('none', 'bronze', 'silver', 'gold', 'elite'));
alter table artisan_profiles add column if not exists level_updated_at timestamptz;
alter table artisan_profiles add column if not exists avg_response_minutes int;

-- ───────── Services the artisan sells ─────────
create table if not exists artisan_services (
  id uuid primary key default gen_random_uuid(),
  artisan_id uuid not null references profiles(id) on delete cascade,
  category_code text not null references service_categories(code),
  name text not null,
  description text,
  pricing_model text not null default 'quote' check (pricing_model in ('fixed', 'hourly', 'per_unit', 'inspection', 'quote')),
  starting_price_kobo bigint,           -- advertised "from" price; never a final quote
  unit_label text,
  est_duration text,
  locations text[] not null default '{}',
  emergency boolean not null default false,
  emergency_fee_kobo bigint not null default 0,
  inspection_fee_kobo bigint not null default 0,
  weekend_pct int not null default 0 check (weekend_pct between 0 and 100),
  materials_included boolean not null default false,
  warranty_days int not null default 0 check (warranty_days between 0 and 1825),
  warranty_terms text,
  requirements text,
  exclusions text,
  photos text[] not null default '{}',
  min_job_kobo bigint not null default 0,
  max_daily_jobs int,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists artisan_services_artisan_idx on artisan_services(artisan_id);
create index if not exists artisan_services_cat_idx on artisan_services(category_code) where active;

-- ───────── Credentials: certificates, licences, insurance, associations, training ─────────
create table if not exists artisan_credentials (
  id uuid primary key default gen_random_uuid(),
  artisan_id uuid not null references profiles(id) on delete cascade,
  kind text not null check (kind in ('certificate', 'licence', 'insurance', 'association', 'training', 'reference')),
  title text not null,
  issuer text,
  number text,
  storage_path text,                    -- private upload; admins open it with a signed URL
  category_codes text[] not null default '{}',
  issued_on date,
  expires_on date,
  status text not null default 'pending' check (status in ('pending', 'verified', 'rejected', 'expired')),
  review_note text,
  reviewed_by uuid references profiles(id),
  reviewed_at timestamptz,
  expiry_notified_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists artisan_credentials_artisan_idx on artisan_credentials(artisan_id);

-- ───────── Jobs: customer requests, direct hire, scheduling, team assignment ─────────
alter table jobs alter column property_id drop not null;
alter table jobs drop constraint if exists jobs_created_by_check;
alter table jobs add constraint jobs_created_by_check check (created_by in ('tenant', 'landlord', 'customer'));
alter table jobs drop constraint if exists jobs_payer_check;
alter table jobs add constraint jobs_payer_check check (payer in ('tenant', 'landlord', 'customer'));
alter table jobs add column if not exists address text;           -- customer jobs: private until hired
alter table jobs add column if not exists area text;
alter table jobs add column if not exists city text;
alter table jobs add column if not exists state text;
alter table jobs add column if not exists lga text;
alter table jobs add column if not exists lat double precision;
alter table jobs add column if not exists lng double precision;
alter table jobs add column if not exists service_code text;      -- service_categories code
alter table jobs add column if not exists service_id uuid references artisan_services(id) on delete set null;
alter table jobs add column if not exists invited_artisan_id uuid references profiles(id);
alter table jobs add column if not exists requested_date date;
alter table jobs add column if not exists preferred_time text;
alter table jobs add column if not exists inspection_required boolean not null default false;
alter table jobs add column if not exists materials_required boolean;
alter table jobs add column if not exists high_risk boolean not null default false;
alter table jobs add column if not exists scheduled_at timestamptz;
alter table jobs add column if not exists checked_in_at timestamptz;
alter table jobs add column if not exists check_in_lat double precision;
alter table jobs add column if not exists check_in_lng double precision;
alter table jobs add column if not exists check_in_method text;
alter table jobs add column if not exists paused_at timestamptz;
alter table jobs add column if not exists pause_reason text;
alter table jobs add column if not exists assigned_technician_id uuid references profiles(id);
alter table jobs add column if not exists supervisor_id uuid references profiles(id);
alter table jobs add column if not exists deadline_at timestamptz;
alter table jobs add column if not exists internal_approved_at timestamptz;
alter table jobs add column if not exists contract_id uuid;
alter table jobs add column if not exists reminder_sent_at timestamptz;
alter table jobs add column if not exists followup_sent_at timestamptz;
create index if not exists jobs_invited_idx on jobs(invited_artisan_id) where invited_artisan_id is not null;
create index if not exists jobs_tech_idx on jobs(assigned_technician_id) where assigned_technician_id is not null;
create index if not exists jobs_artisan_sched_idx on jobs(artisan_id, scheduled_at);

-- ───────── Quotations v2 ─────────
alter table job_quotes drop constraint if exists job_quotes_status_check;
alter table job_quotes add constraint job_quotes_status_check check (status in ('draft', 'pending', 'accepted', 'declined', 'withdrawn', 'expired'));
alter table job_quotes add column if not exists scope text;
alter table job_quotes add column if not exists exclusions text;
alter table job_quotes add column if not exists milestones jsonb not null default '[]';   -- [{label, pct}]
alter table job_quotes add column if not exists deposit_pct int;
alter table job_quotes add column if not exists warranty_days int not null default 0;
alter table job_quotes add column if not exists warranty_terms text;
alter table job_quotes add column if not exists valid_until timestamptz;
alter table job_quotes add column if not exists proposed_date date;
alter table job_quotes add column if not exists terms text;
alter table job_quotes add column if not exists viewed_at timestamptz;
alter table job_quotes add column if not exists revised_at timestamptz;
alter table job_quotes add column if not exists counter_amount_kobo bigint;
alter table job_quotes add column if not exists counter_note text;
alter table job_quotes add column if not exists counter_status text check (counter_status is null or counter_status in ('pending', 'accepted', 'declined'));
alter table job_quotes add column if not exists technician_id uuid references profiles(id);
alter table job_quotes add column if not exists followup_sent_at timestamptz;

create table if not exists quote_templates (
  id uuid primary key default gen_random_uuid(),
  artisan_id uuid not null references profiles(id) on delete cascade,
  name text not null,
  lines jsonb not null default '[]',
  scope text, exclusions text, notes text,
  warranty_days int not null default 0, warranty_terms text,
  created_at timestamptz not null default now()
);

-- ───────── Variation orders (extra work found after starting) ─────────
create table if not exists job_variations (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references jobs(id) on delete cascade,
  artisan_id uuid not null references profiles(id),
  description text not null,
  reason text not null,
  materials jsonb not null default '[]',
  labour_kobo bigint not null default 0,
  amount_kobo bigint not null check (amount_kobo > 0),
  extra_days int not null default 0,
  photos text[] not null default '{}',
  status text not null default 'pending' check (status in ('pending', 'approved', 'awaiting_payment', 'paid', 'rejected', 'withdrawn')),
  decided_at timestamptz,
  decision_note text,
  created_at timestamptz not null default now()
);
create index if not exists job_variations_job_idx on job_variations(job_id);
alter table payments add column if not exists variation_id uuid references job_variations(id);

-- ───────── Progress updates, reschedules, saved jobs, materials ─────────
create table if not exists job_updates (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references jobs(id) on delete cascade,
  author_id uuid not null references profiles(id),
  kind text not null check (kind in ('progress', 'check_in', 'pause', 'resume', 'note', 'internal_approval', 'assignment')),
  body text,
  photos text[] not null default '{}',
  lat double precision, lng double precision,
  created_at timestamptz not null default now()
);
create index if not exists job_updates_job_idx on job_updates(job_id, created_at);

create table if not exists job_reschedules (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references jobs(id) on delete cascade,
  requested_by uuid not null references profiles(id),
  proposed_at timestamptz not null,
  reason text,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'declined', 'withdrawn')),
  decided_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists saved_jobs (
  artisan_id uuid not null references profiles(id) on delete cascade,
  job_id uuid not null references jobs(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (artisan_id, job_id)
);

alter table job_declines add column if not exists reason text;
alter table job_declines add column if not exists created_at timestamptz not null default now();

create table if not exists job_materials (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references jobs(id) on delete cascade,
  item text not null,
  qty numeric not null default 1 check (qty > 0),
  unit_cost_kobo bigint not null default 0,
  supplied_by text not null default 'artisan' check (supplied_by in ('artisan', 'customer')),
  supplier text,
  receipt_url text,
  purchased boolean not null default false,
  delivered boolean not null default false,
  unused_qty numeric not null default 0,
  created_at timestamptz not null default now()
);

-- ───────── Invoices (unique numbers, partial payment, credit notes) ─────────
create sequence if not exists job_invoice_seq start 1001;
create table if not exists job_invoices (
  id uuid primary key default gen_random_uuid(),
  invoice_no text not null unique default ('RC-INV-' || lpad(nextval('job_invoice_seq')::text, 6, '0')),
  job_id uuid not null references jobs(id) on delete cascade,
  artisan_id uuid not null references profiles(id),
  customer_id uuid not null references profiles(id),
  kind text not null default 'invoice' check (kind in ('invoice', 'credit_note')),
  lines jsonb not null default '[]',
  subtotal_kobo bigint not null default 0,
  commission_kobo bigint not null default 0,
  total_kobo bigint not null default 0,
  paid_kobo bigint not null default 0,
  status text not null default 'issued' check (status in ('draft', 'issued', 'partially_paid', 'paid', 'void')),
  note text,
  issued_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
create index if not exists job_invoices_artisan_idx on job_invoices(artisan_id, issued_at desc);
create index if not exists job_invoices_job_idx on job_invoices(job_id);

-- ───────── Disputes ─────────
create table if not exists job_disputes (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references jobs(id) on delete cascade,
  opened_by uuid not null references profiles(id),
  category text not null check (category in ('poor_workmanship', 'incomplete_work', 'property_damage', 'unauthorised_charges', 'no_show',
    'delays', 'wrong_materials', 'misrepresentation', 'payment', 'conduct', 'safety', 'fraud', 'other')),
  description text not null,
  status text not null default 'open' check (status in ('open', 'responded', 'under_review', 'resolved', 'appealed', 'closed')),
  respond_by timestamptz,
  response text,
  responded_at timestamptz,
  mediation_requested boolean not null default false,
  resolution text check (resolution is null or resolution in ('completion', 'correction', 'partial_refund', 'full_refund', 'other')),
  resolution_note text,
  refund_kobo bigint,
  resolved_by uuid references profiles(id),
  resolved_at timestamptz,
  appeal_reason text,
  appealed_by uuid references profiles(id),
  appealed_at timestamptz,
  created_at timestamptz not null default now()
);
create unique index if not exists job_disputes_open_idx on job_disputes(job_id) where status not in ('resolved', 'closed');
create table if not exists job_dispute_evidence (
  id uuid primary key default gen_random_uuid(),
  dispute_id uuid not null references job_disputes(id) on delete cascade,
  author_id uuid not null references profiles(id),
  kind text not null default 'photo' check (kind in ('photo', 'video', 'document', 'message', 'note')),
  url text,
  note text,
  created_at timestamptz not null default now()
);

-- ───────── Digital workmanship warranties ─────────
create table if not exists job_warranties (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null unique references jobs(id) on delete cascade,
  artisan_id uuid not null references profiles(id),
  customer_id uuid not null references profiles(id),
  provider text not null default 'artisan' check (provider in ('artisan', 'business', 'manufacturer')),
  covered text not null,
  exclusions text,
  starts_on date not null,
  ends_on date not null,
  status text not null default 'active' check (status in ('active', 'expired', 'void')),
  expiry_notified_at timestamptz,
  created_at timestamptz not null default now()
);
create table if not exists warranty_claims (
  id uuid primary key default gen_random_uuid(),
  warranty_id uuid not null references job_warranties(id) on delete cascade,
  claimant_id uuid not null references profiles(id),
  description text not null,
  photos text[] not null default '{}',
  status text not null default 'open' check (status in ('open', 'accepted', 'fixed', 'rejected', 'escalated')),
  response text,
  responded_at timestamptz,
  created_at timestamptz not null default now()
);

-- ───────── Detailed reviews ─────────
alter table job_reviews add column if not exists quality int check (quality is null or quality between 1 and 5);
alter table job_reviews add column if not exists professionalism int check (professionalism is null or professionalism between 1 and 5);
alter table job_reviews add column if not exists punctuality int check (punctuality is null or punctuality between 1 and 5);
alter table job_reviews add column if not exists pricing int check (pricing is null or pricing between 1 and 5);
alter table job_reviews add column if not exists cleanliness int check (cleanliness is null or cleanliness between 1 and 5);
alter table job_reviews add column if not exists communication int check (communication is null or communication between 1 and 5);
alter table job_reviews add column if not exists photos text[] not null default '{}';
alter table job_reviews add column if not exists flagged boolean not null default false;
alter table job_reviews add column if not exists flag_reason text;
alter table job_reviews add column if not exists hidden boolean not null default false;

-- ───────── CRM notes ─────────
create table if not exists artisan_customer_notes (
  artisan_id uuid not null references profiles(id) on delete cascade,
  customer_id uuid not null references profiles(id) on delete cascade,
  note text,
  tags text[] not null default '{}',
  updated_at timestamptz not null default now(),
  primary key (artisan_id, customer_id)
);

-- ───────── Teams: artisan business roles ─────────
do $$ declare c text; begin
  for c in select conname from pg_constraint where conrelid = 'team_members'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%permissions%' loop
    execute format('alter table team_members drop constraint %I', c);
  end loop;
end $$;
alter table team_members add constraint team_members_permissions_check
  check (permissions <@ array['listings', 'bookings', 'tenancies', 'finance', 'jobs', 'customers', 'team']::text[]);
alter table team_members add column if not exists artisan_role text;
alter table team_members drop constraint if exists team_members_artisan_role_check;
alter table team_members add constraint team_members_artisan_role_check
  check (artisan_role is null or artisan_role in ('admin', 'operations', 'supervisor', 'technician', 'finance', 'support'));
alter table team_members add column if not exists skills text[] not null default '{}';
alter table team_members add column if not exists working_hours text;

-- ───────── Tools and equipment (business accounts) ─────────
create table if not exists artisan_tools (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references profiles(id) on delete cascade,
  name text not null,
  condition text not null default 'good' check (condition in ('new', 'good', 'fair', 'needs_repair', 'retired')),
  assigned_to uuid references profiles(id),
  next_service_on date,
  cost_kobo bigint,
  rented boolean not null default false,
  notes text,
  created_at timestamptz not null default now()
);

-- ───────── Recurring maintenance contracts ─────────
create table if not exists maintenance_contracts (
  id uuid primary key default gen_random_uuid(),
  artisan_id uuid not null references profiles(id),
  customer_id uuid not null references profiles(id),
  property_id uuid references properties(id),
  title text not null,
  scope text not null,
  category_code text,
  frequency text not null check (frequency in ('monthly', 'quarterly', 'biannual', 'yearly')),
  price_kobo bigint not null check (price_kobo > 0),
  address text,
  area text,
  starts_on date not null,
  ends_on date,
  next_visit_on date,
  status text not null default 'proposed' check (status in ('proposed', 'active', 'paused', 'declined', 'ended')),
  created_at timestamptz not null default now()
);
alter table jobs drop constraint if exists jobs_contract_fk;
alter table jobs add constraint jobs_contract_fk foreign key (contract_id) references maintenance_contracts(id) on delete set null;

-- ───────── Artisan Academy ─────────
create table if not exists academy_courses (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  module text not null check (module in ('customer_service', 'business', 'technical', 'safety', 'digital', 'quotation', 'finance', 'marketing', 'quality', 'compliance')),
  title text not null,
  summary text not null,
  body text not null,                  -- markdown-ish plain text
  video_url text,
  minutes int not null default 5,
  quiz jsonb not null default '[]',    -- [{q, options[], answer}]
  published boolean not null default true,
  sort_order int not null default 0,
  created_at timestamptz not null default now()
);
create table if not exists academy_progress (
  user_id uuid not null references profiles(id) on delete cascade,
  course_id uuid not null references academy_courses(id) on delete cascade,
  completed_at timestamptz,
  score int,
  certificate_no text unique,
  primary key (user_id, course_id)
);
insert into academy_courses (slug, module, title, summary, body, minutes, quiz, sort_order) values
 ('first-impressions', 'customer_service', 'First impressions on a job', 'Arrive, introduce yourself and agree the plan before you touch anything.',
  E'1. Confirm the visit the day before and say when you will arrive.\n2. On arrival, greet the customer, show your RentCreeb profile and check in on the app.\n3. Look at the problem with the customer and repeat back what they asked for.\n4. Agree what you will do today, what it costs and how long it takes before starting.\n5. Protect floors and furniture, and keep the work area tidy.\n6. Before leaving, show the finished work, clean up and ask the customer to confirm in the app.',
  6, '[{"q":"When should you agree the price?","options":["After the work","Before starting","When the customer asks"],"answer":1},{"q":"What should you do on arrival?","options":["Start work immediately","Greet the customer and check in","Ask for cash"],"answer":1}]', 1),
 ('pricing-a-job', 'quotation', 'Pricing a job so you make a profit', 'Separate labour from materials and include transport, so the customer sees a fair, clear quote.',
  E'1. List every material with quantity and unit price; mark them as materials (they are not charged commission).\n2. Price your labour by the time the job really takes, including travel time.\n3. Add transport and any equipment rental as separate lines.\n4. Say what is included and what is not (exclusions).\n5. Give a validity date: material prices change.\n6. If you find extra work later, raise a variation in the app. Never ask for extra money outside the app.',
  8, '[{"q":"Which lines are excluded from RentCreeb commission?","options":["Labour","Materials","Transport"],"answer":1},{"q":"You find extra damage mid-job. What do you do?","options":["Charge extra in cash","Raise a variation for approval","Ignore it"],"answer":1}]', 2),
 ('electrical-safety', 'safety', 'Electrical safety basics', 'Isolate, test, then work. Never take short cuts on live circuits.',
  E'1. Switch off and isolate the circuit at the distribution board; lock or tag it.\n2. Test that it is dead with a working tester before touching conductors.\n3. Use insulated tools and wear appropriate footwear.\n4. Do not overload circuits; size cables and breakers correctly.\n5. If the installation is unsafe, stop and explain the risk to the customer in writing.\n6. Installation work needs professional verification on RentCreeb.',
  7, '[{"q":"What comes first?","options":["Test the circuit","Isolate the circuit","Start the job"],"answer":1}]', 3),
 ('getting-paid', 'digital', 'Getting paid on RentCreeb', 'How protected payments, commission and withdrawals work.',
  E'1. The customer pays into a protected payment before work starts.\n2. When you finish, upload photos and mark the job complete.\n3. When the customer confirms, the payment is released to your wallet minus 8% of the labour (materials are not charged).\n4. Withdraw to your verified bank account at any time.\n5. If there is a dispute, the money is held until it is resolved. Upload your evidence quickly.',
  5, '[{"q":"When is the payment released?","options":["When you arrive","When the customer confirms completion","Never"],"answer":1}]', 4),
 ('records-and-cash-flow', 'finance', 'Records and cash flow', 'Know your real profit each month.',
  E'1. Keep receipts for every material you buy; attach them to the job.\n2. Check your monthly earnings statement in Earnings.\n3. Set aside money for tools, transport and slow months.\n4. Track which services make you the most profit (Business → Analytics).',
  5, '[]', 5),
 ('great-portfolio', 'marketing', 'Build a portfolio that wins jobs', 'Before-and-after photos and short descriptions sell your work.',
  E'1. Take a clear "before" photo and an "after" photo from the same angle.\n2. Write one line about what you did and the area (not the full address).\n3. Ask happy customers to leave a review in the app.\n4. Share your RentCreeb profile link on WhatsApp and social media.',
  4, '[]', 6)
on conflict (slug) do nothing;

-- ───────── Awards (admin actions are audited in admin_actions, migration 011) ─────────
create table if not exists artisan_awards (
  id uuid primary key default gen_random_uuid(),
  artisan_id uuid not null references profiles(id) on delete cascade,
  award text not null check (award in ('artisan_of_the_month', 'best_customer_service', 'best_workmanship', 'most_reliable', 'rising_artisan', 'best_business', 'community_impact')),
  period text not null,
  note text,
  awarded_by uuid references profiles(id),
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  unique (artisan_id, award, period)
);

-- ───────── Paid artisan plans on (spec §16) ─────────
update subscription_plans set active = true,
  limits = '{"portfolio":60,"templates":20,"seats":1,"locations":2,"pro":true}',
  features = array['More portfolio space (60 items)','Advanced job analytics','Customer list (CRM) and notes','Saved quote templates','Automated customer follow-ups','Earnings reports and exports','Enhanced business profile','Additional promotional tools'],
  description = 'For an individual artisan who wants to run their work professionally'
  where code = 'artisan_pro';
update subscription_plans set active = true,
  limits = '{"portfolio":200,"templates":100,"seats":10,"locations":10,"pro":true,"business":true}',
  features = array['Multiple technicians (10 seats)','Team management and job assignment','Business performance dashboard','Multiple service locations','Advanced quotation and invoicing','Staff productivity reports','Full business profile branding','Exportable reports','Priority operational support'],
  description = 'For a growing service business with technicians'
  where code = 'artisan_business';
update subscription_plans set limits = '{"portfolio":12,"templates":3,"seats":1,"locations":1}'
  where code = 'artisan_free' and (limits = '{}' or limits is null);

-- ───────── Artisan promotions (spec §19; always labelled Sponsored) ─────────
do $$ declare c text; begin
  for c in select conname from pg_constraint where conrelid = 'promotion_products'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%target%' loop
    execute format('alter table promotion_products drop constraint %I', c);
  end loop;
  for c in select conname from pg_constraint where conrelid = 'promotions'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%target%' loop
    execute format('alter table promotions drop constraint %I', c);
  end loop;
end $$;
alter table promotion_products add constraint promotion_products_target_check check (target in ('listing', 'project', 'artisan', 'service'));
alter table promotions add constraint promotions_target_check check (target in ('listing', 'project', 'artisan', 'service'));
do $$ declare c text; begin
  for c in select conname from pg_constraint where conrelid = 'promotion_products'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%kind%' loop
    execute format('alter table promotion_products drop constraint %I', c);
  end loop;
end $$;
alter table promotion_products add constraint promotion_products_kind_check
  check (kind in ('boost', 'featured', 'premium', 'spotlight', 'area_top', 'credits', 'campaign', 'category_spotlight'));
insert into promotion_products (code, target, kind, name, description, price_kobo, duration_days, credits, on_homepage, contact_sales, sort_order, active)
select * from (values
  ('artisan_boost_1', 'artisan', 'boost', 'Profile Boost', 'Lift your profile in artisan search for 24 hours', 50000::bigint, 1, 0, false, false, 60, true),
  ('artisan_category_7', 'artisan', 'category_spotlight', 'Category Spotlight', 'Top of your main category for 7 days', 300000::bigint, 7, 0, false, false, 62, true),
  ('artisan_area_7', 'artisan', 'area_top', 'Local Area Promotion', 'Top of artisan search in one area for 7 days', 250000::bigint, 7, 0, false, false, 63, true),
  ('service_boost_1', 'service', 'boost', 'Service Boost', 'Lift one service in search for 24 hours', 50000::bigint, 1, 0, false, false, 64, true),
  ('service_featured_7', 'service', 'featured', 'Featured Service', 'Feature one service for 7 days', 150000::bigint, 7, 0, false, false, 65, true)
) v(code, target, kind, name, description, price_kobo, duration_days, credits, on_homepage, contact_sales, sort_order, active)
where exists (select 1 from information_schema.columns where table_name = 'promotion_products' and column_name = 'code')
on conflict (code) do nothing;

-- ───────── Partner categories for suppliers, finance and training (spec §10, §21) ─────────
do $$ declare c text; begin
  for c in select conname from pg_constraint where conrelid = 'partners'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%category%' loop
    execute format('alter table partners drop constraint %I', c);
  end loop;
end $$;
alter table partners add constraint partners_category_check check (category in ('moving', 'cleaning', 'internet', 'insurance', 'legal', 'valuation',
  'furniture', 'security', 'mortgage', 'materials', 'finance', 'training', 'health', 'other'));
alter table partners add column if not exists audience text not null default 'everyone';
alter table partners drop constraint if exists partners_audience_check;
alter table partners add constraint partners_audience_check check (audience in ('everyone', 'artisans'));

notify pgrst, 'reload schema';
