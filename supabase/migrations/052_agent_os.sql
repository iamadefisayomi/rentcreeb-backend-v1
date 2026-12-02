-- 052: Agent OS (agent spec §1–§31). Re-runnable.
--
--   • Agent profiles: account type, specialisations (each with its own service page), professional verification,
--     account status, earned level; agencies = teams of kind 'agency' with branches, roles, lead policy and splits.
--   • Inventory: sourcing records, internal reference, exclusivity, availability confirmation (30 days, paused after
--     14 overdue), market state (reserved / under offer / sold …), scheduled publishing, quality score, collaboration
--     settings, duplicate review queue.
--   • CRM: leads with source, stage pipeline, assignment history, follow-ups, saved requirements (matching), contacts.
--   • Viewings (no-fee appointments) beside paid inspections; check-in and inspection reports on both.
--   • Offers with counter history and owner approval (in app, or uploaded proof); transactions with documents.
--   • Commissions: agreement + splits all parties accept; RentCreeb collects the commission (payment purpose
--     'commission', escrow kind 'commission') and pays each beneficiary on completion; or records private payment
--     with evidence (never shown as a RentCreeb payment). Ledger of entries per beneficiary.
--   • Collaboration agreements (property sharing, referrals, co-brokerage, inspection help, developer and agency
--     partnerships), developer sales partners and prospects, shortlet referral settings.
--   • Detailed agent reviews, agent awards, agent credentials, Academy courses for agents.

-- ───────── Agent profile ─────────
create table if not exists agent_profiles (
  user_id uuid primary key references profiles(id) on delete cascade,
  account_type text not null default 'independent' check (account_type in ('independent', 'agency', 'consultant', 'developer_sales', 'letting_agent')),
  display_name text,
  title text,
  bio text,
  years_experience int check (years_experience is null or years_experience between 0 and 70),
  specializations text[] not null default '{}',
  service_areas text[] not null default '{}',
  languages text[] not null default '{}',
  min_price_kobo bigint, max_price_kobo bigint,
  previous_agencies text,
  qualifications text,
  associations text,
  website text,
  socials jsonb not null default '{}',
  emergency_contact_name text,   -- private
  emergency_contact_phone text,  -- private
  professional_status text not null default 'none' check (professional_status in ('none', 'submitted', 'verified', 'rejected')),
  professional_note text,
  professional_verified_at timestamptz,
  account_status text not null default 'active' check (account_status in ('active', 'restricted', 'under_review', 'suspended')),
  account_status_reason text,
  level text not null default 'none' check (level in ('none', 'bronze', 'silver', 'gold', 'elite')),
  level_updated_at timestamptz,
  avg_response_minutes int,
  public_slug text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists agent_profiles_slug_idx on agent_profiles (lower(public_slug)) where public_slug is not null;

-- One page per specialisation (spec §2): property types, transaction type, coverage, price range, partnerships.
create table if not exists agent_specializations (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references profiles(id) on delete cascade,
  code text not null check (code in ('residential_rentals', 'residential_sales', 'commercial_leasing', 'commercial_sales', 'land_sales', 'shortlet_brokerage',
    'property_investment', 'off_plan_sales', 'estate_sales', 'relocation', 'consultancy', 'management_referrals')),
  property_types text[] not null default '{}',
  transaction_type text check (transaction_type is null or transaction_type in ('rent', 'sale', 'lease', 'both')),
  areas text[] not null default '{}',
  min_price_kobo bigint, max_price_kobo bigint,
  years_experience int,
  qualifications text,
  partnerships text,
  description text,
  created_at timestamptz not null default now(),
  unique (agent_id, code)
);

create table if not exists agent_credentials (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references profiles(id) on delete cascade,
  kind text not null check (kind in ('licence', 'association', 'qualification', 'reference', 'other')),
  title text not null, issuer text, number text, storage_path text,
  expires_on date,
  status text not null default 'pending' check (status in ('pending', 'verified', 'rejected', 'expired')),
  review_note text, reviewed_by uuid references profiles(id), reviewed_at timestamptz,
  created_at timestamptz not null default now()
);

-- ───────── Agencies: teams of kind 'agency' ─────────
alter table teams add column if not exists kind text not null default 'team';
alter table teams drop constraint if exists teams_kind_check;
alter table teams add constraint teams_kind_check check (kind in ('team', 'agency'));
alter table teams add column if not exists lead_policy text not null default 'agency';
alter table teams drop constraint if exists teams_lead_policy_check;
alter table teams add constraint teams_lead_policy_check check (lead_policy in ('agent', 'agency', 'shared'));
alter table teams add column if not exists distribution text not null default 'manual';
alter table teams drop constraint if exists teams_distribution_check;
alter table teams add constraint teams_distribution_check check (distribution in ('manual', 'round_robin', 'location', 'specialization', 'workload'));
alter table teams add column if not exists rr_cursor int not null default 0;
alter table teams add column if not exists split_agent_pct int not null default 70 check (split_agent_pct between 0 and 100);
alter table teams add column if not exists split_agency_sourced_agent_pct int not null default 50 check (split_agency_sourced_agent_pct between 0 and 100);
alter table teams add column if not exists announcement text;

create table if not exists agency_branches (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references teams(id) on delete cascade,
  name text not null, area text, manager_id uuid references profiles(id),
  created_at timestamptz not null default now()
);
do $$ declare c text; begin
  for c in select conname from pg_constraint where conrelid = 'team_members'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%permissions%' loop
    execute format('alter table team_members drop constraint %I', c);
  end loop;
end $$;
alter table team_members add constraint team_members_permissions_check
  check (permissions <@ array['listings', 'bookings', 'tenancies', 'finance', 'jobs', 'customers', 'team', 'leads', 'offers', 'marketing', 'compliance']::text[]);
alter table team_members add column if not exists agent_role text;
alter table team_members drop constraint if exists team_members_agent_role_check;
alter table team_members add constraint team_members_agent_role_check check (agent_role is null or agent_role in
  ('admin', 'branch_manager', 'sales_manager', 'listing_manager', 'agent', 'junior_agent', 'finance', 'marketing', 'compliance'));
alter table team_members add column if not exists branch_id uuid references agency_branches(id) on delete set null;
alter table team_members add column if not exists listing_quota int;
alter table team_members add column if not exists areas text[] not null default '{}';
alter table team_members add column if not exists specializations text[] not null default '{}';

-- ───────── Inventory on properties ─────────
alter table properties add column if not exists internal_ref text;
alter table properties add column if not exists source_type text;
alter table properties drop constraint if exists properties_source_type_check;
alter table properties add constraint properties_source_type_check check (source_type is null or source_type in ('landlord', 'agent', 'developer', 'manager', 'import', 'network', 'own'));
alter table properties add column if not exists source_name text;          -- private
alter table properties add column if not exists source_contact text;       -- private
alter table properties add column if not exists owner_name text;           -- private: landlord / seller
alter table properties add column if not exists owner_phone text;          -- private
alter table properties add column if not exists sourced_at date;
alter table properties add column if not exists listing_agent_id uuid references profiles(id);
alter table properties add column if not exists team_id uuid references teams(id) on delete set null;
alter table properties add column if not exists exclusive boolean not null default false;
alter table properties add column if not exists exclusive_until date;
alter table properties add column if not exists market_state text not null default 'available';
alter table properties drop constraint if exists properties_market_state_check;
alter table properties add constraint properties_market_state_check check (market_state in ('available', 'reserved', 'under_offer', 'rented', 'sold', 'unavailable', 'expired'));
alter table properties add column if not exists last_confirmed_at timestamptz;
alter table properties add column if not exists availability_paused_at timestamptz;
alter table properties add column if not exists confirm_reminded_at timestamptz;
alter table properties add column if not exists publish_at timestamptz;
alter table properties add column if not exists quality_score int;
alter table properties add column if not exists service_charge_kobo bigint check (service_charge_kobo is null or service_charge_kobo >= 0);
alter table properties add column if not exists legal_fee_kobo bigint check (legal_fee_kobo is null or legal_fee_kobo >= 0);
alter table properties add column if not exists negotiable boolean;
alter table properties add column if not exists available_from date;
alter table properties add column if not exists furnishing text;
alter table properties add column if not exists condition text;
alter table properties add column if not exists toilets int;
alter table properties add column if not exists floor_plan_urls text[] not null default '{}';
alter table properties add column if not exists virtual_tour_url text;
alter table properties add column if not exists inspection_instructions text;
alter table properties add column if not exists authority_expires_on date;
-- Collaboration (spec §7.3): who else may market it and on what terms.
alter table properties add column if not exists collab_mode text not null default 'none';
alter table properties drop constraint if exists properties_collab_mode_check;
alter table properties add constraint properties_collab_mode_check check (collab_mode in ('none', 'referral', 'co_broke', 'open'));
alter table properties add column if not exists collab_split_pct int check (collab_split_pct is null or collab_split_pct between 1 and 100);
alter table properties add column if not exists collab_referral_fee_kobo bigint;
alter table properties add column if not exists collab_show_details boolean not null default false;
alter table properties add column if not exists collab_until date;
-- Shortlet referrals (spec §16): set by the host.
alter table properties add column if not exists shortlet_referral_pct int check (shortlet_referral_pct is null or shortlet_referral_pct between 1 and 50);
update properties set last_confirmed_at = coalesce(last_confirmed_at, updated_at, created_at) where last_confirmed_at is null;
create index if not exists properties_confirm_idx on properties (last_confirmed_at) where status = 'approved';
create index if not exists properties_collab_idx on properties (collab_mode) where collab_mode <> 'none';

create table if not exists property_availability_log (
  id bigserial primary key,
  property_id uuid not null references properties(id) on delete cascade,
  actor_id uuid references profiles(id),
  state text not null,
  note text,
  created_at timestamptz not null default now()
);
create table if not exists property_duplicates (
  id uuid primary key default gen_random_uuid(),
  property_id uuid not null references properties(id) on delete cascade,
  other_id uuid not null references properties(id) on delete cascade,
  score int not null,
  reasons text[] not null default '{}',
  status text not null default 'open' check (status in ('open', 'dismissed', 'confirmed')),
  decided_by uuid references profiles(id), decided_at timestamptz,
  created_at timestamptz not null default now(),
  unique (property_id, other_id)
);

-- ───────── CRM ─────────
create table if not exists agent_leads (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references profiles(id) on delete cascade,      -- the agent (or agency owner) the lead belongs to
  team_id uuid references teams(id) on delete set null,
  assigned_to uuid references profiles(id),
  customer_id uuid references profiles(id) on delete set null,
  name text not null, phone text, email text,
  preferred_contact text check (preferred_contact is null or preferred_contact in ('chat', 'call', 'whatsapp', 'email', 'sms')),
  property_id uuid references properties(id) on delete set null,
  transaction_type text check (transaction_type is null or transaction_type in ('rent', 'buy', 'lease', 'shortlet', 'invest')),
  location text, budget_min_kobo bigint, budget_max_kobo bigint, bedrooms int, timeline text, funding_note text,
  source text not null default 'manual' check (source in ('listing', 'search', 'featured', 'campaign', 'agent_referral', 'profile', 'website', 'social', 'import', 'customer_referral', 'shortlet', 'inspection', 'manual')),
  referred_by uuid references profiles(id),
  priority text not null default 'normal' check (priority in ('low', 'normal', 'high', 'hot')),
  stage text not null default 'new' check (stage in ('new', 'contacted', 'qualified', 'matched', 'inspection_scheduled', 'inspection_done', 'negotiation', 'documentation', 'won', 'lost')),
  lost_reason text,
  category text not null default 'buyer_tenant' check (category in ('buyer_tenant', 'landlord', 'investor', 'corporate', 'developer', 'manager', 'agent')),
  tags text[] not null default '{}',
  next_follow_up_at timestamptz,
  last_contact_at timestamptz,
  first_response_at timestamptz,
  follow_up_reminded_at timestamptz,
  consent_marketing boolean not null default false,
  birthday date,
  merged_into uuid references agent_leads(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists agent_leads_owner_idx on agent_leads (owner_id, stage);
create index if not exists agent_leads_assigned_idx on agent_leads (assigned_to, stage);
create index if not exists agent_leads_followup_idx on agent_leads (next_follow_up_at) where stage not in ('won', 'lost');
create unique index if not exists agent_leads_customer_property_idx on agent_leads (owner_id, customer_id, property_id) where customer_id is not null and property_id is not null and merged_into is null;

create table if not exists lead_events (
  id bigserial primary key,
  lead_id uuid not null references agent_leads(id) on delete cascade,
  actor_id uuid references profiles(id),
  kind text not null check (kind in ('created', 'note', 'call', 'message', 'stage', 'assignment', 'transfer', 'follow_up', 'merge', 'match', 'viewing', 'offer')),
  body text,
  data jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index if not exists lead_events_lead_idx on lead_events (lead_id, created_at desc);

create table if not exists lead_requirements (
  id uuid primary key default gen_random_uuid(),
  lead_id uuid not null references agent_leads(id) on delete cascade,
  listed_in text check (listed_in is null or listed_in in ('for-rent', 'for-sale', 'short-let')),
  property_type text, areas text[] not null default '{}', min_bedrooms int, max_price_kobo bigint, min_price_kobo bigint,
  must_have text[] not null default '{}',
  needed_by date,
  active boolean not null default true,
  last_matched_at timestamptz,
  created_at timestamptz not null default now()
);
create table if not exists lead_matches (
  requirement_id uuid not null references lead_requirements(id) on delete cascade,
  property_id uuid not null references properties(id) on delete cascade,
  score int not null default 0,
  status text not null default 'new' check (status in ('new', 'shared', 'dismissed')),
  created_at timestamptz not null default now(),
  primary key (requirement_id, property_id)
);

-- ───────── Viewings (agent appointments) and inspection reports ─────────
create table if not exists agent_viewings (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references profiles(id) on delete cascade,
  team_id uuid references teams(id) on delete set null,
  assigned_to uuid references profiles(id),
  co_agent_id uuid references profiles(id),
  lead_id uuid references agent_leads(id) on delete set null,
  property_id uuid references properties(id) on delete set null,
  scheduled_at timestamptz not null,
  status text not null default 'confirmed' check (status in ('requested', 'confirmed', 'en_route', 'arrived', 'completed', 'absent', 'rescheduled', 'cancelled')),
  fee_kobo bigint not null default 0,             -- informational only; paid inspections use bookings
  instructions text,
  checked_in_at timestamptz, check_in_lat double precision, check_in_lng double precision,
  report jsonb,
  reminded_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists agent_viewings_agent_idx on agent_viewings (agent_id, scheduled_at);
alter table bookings add column if not exists assigned_agent_id uuid references profiles(id);
alter table bookings add column if not exists checked_in_at timestamptz;
alter table bookings add column if not exists attendance text check (attendance is null or attendance in ('attended', 'absent'));
alter table bookings add column if not exists report jsonb;
alter table bookings add column if not exists lead_id uuid references agent_leads(id) on delete set null;

-- ───────── Offers and transactions ─────────
create table if not exists property_offers (
  id uuid primary key default gen_random_uuid(),
  property_id uuid not null references properties(id) on delete cascade,
  agent_id uuid not null references profiles(id),
  owner_id uuid not null references profiles(id),                -- the property owner who must accept
  lead_id uuid references agent_leads(id) on delete set null,
  customer_id uuid references profiles(id),
  customer_name text,
  kind text not null check (kind in ('rent', 'purchase', 'lease', 'land', 'commercial_lease', 'off_plan', 'renewal')),
  amount_kobo bigint not null check (amount_kobo > 0),
  payment_terms text, proposed_date date, expires_at timestamptz, conditions text, notes text,
  documents text[] not null default '{}',
  status text not null default 'submitted' check (status in ('draft', 'submitted', 'countered', 'accepted', 'rejected', 'withdrawn', 'expired')),
  counter_amount_kobo bigint, counter_note text, countered_by uuid references profiles(id),
  decided_by uuid references profiles(id), decided_at timestamptz,
  acceptance text check (acceptance is null or acceptance in ('in_app', 'uploaded_proof')),
  proof_path text,
  proof_status text check (proof_status is null or proof_status in ('pending', 'reviewed', 'rejected')),
  proof_note text,
  created_at timestamptz not null default now()
);
create index if not exists property_offers_property_idx on property_offers (property_id, status);
create table if not exists offer_events (
  id bigserial primary key,
  offer_id uuid not null references property_offers(id) on delete cascade,
  actor_id uuid references profiles(id),
  kind text not null check (kind in ('submitted', 'countered', 'accepted', 'rejected', 'withdrawn', 'expired', 'proof_uploaded', 'proof_reviewed')),
  amount_kobo bigint, note text,
  created_at timestamptz not null default now()
);

create table if not exists property_transactions (
  id uuid primary key default gen_random_uuid(),
  offer_id uuid references property_offers(id) on delete set null,
  property_id uuid references properties(id) on delete set null,
  agent_id uuid not null references profiles(id),
  team_id uuid references teams(id) on delete set null,
  customer_id uuid references profiles(id), customer_name text,
  owner_id uuid references profiles(id), owner_name text,
  kind text not null,
  agreed_amount_kobo bigint not null,
  payment_schedule jsonb not null default '[]',
  fees jsonb not null default '{}',
  status text not null default 'offer_accepted' check (status in ('draft', 'offer_submitted', 'negotiation', 'offer_accepted', 'documentation_pending',
    'payment_pending', 'payment_confirmed', 'awaiting_completion', 'completed', 'cancelled', 'disputed')),
  completion_conditions text,
  customer_confirmed_at timestamptz,
  owner_confirmed_at timestamptz,
  completed_at timestamptz,
  cancel_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table if not exists transaction_documents (
  id uuid primary key default gen_random_uuid(),
  transaction_id uuid not null references property_transactions(id) on delete cascade,
  uploaded_by uuid not null references profiles(id),
  kind text not null check (kind in ('offer_letter', 'tenancy_agreement', 'sale_agreement', 'reservation', 'receipt', 'handover', 'owner_confirmation', 'other')),
  storage_path text not null, original_name text,
  visible_to_customer boolean not null default true,
  created_at timestamptz not null default now()
);

-- ───────── Commissions ─────────
create table if not exists commission_agreements (
  id uuid primary key default gen_random_uuid(),
  transaction_id uuid not null unique references property_transactions(id) on delete cascade,
  basis text not null check (basis in ('fixed', 'pct_rent', 'pct_sale', 'referral_flat', 'developer', 'custom')),
  rate_pct numeric(5,2) check (rate_pct is null or (rate_pct > 0 and rate_pct <= 100)),
  fixed_kobo bigint check (fixed_kobo is null or fixed_kobo > 0),
  total_kobo bigint not null check (total_kobo > 0),
  payer text not null check (payer in ('customer', 'owner', 'developer')),
  payer_id uuid references profiles(id),
  settlement text not null default 'rentcreeb' check (settlement in ('rentcreeb', 'private')),
  status text not null default 'proposed' check (status in ('proposed', 'agreed', 'funded', 'settled', 'disputed', 'cancelled')),
  escrow_id uuid,
  terms text,
  created_by uuid not null references profiles(id),
  created_at timestamptz not null default now()
);
create table if not exists commission_splits (
  id uuid primary key default gen_random_uuid(),
  agreement_id uuid not null references commission_agreements(id) on delete cascade,
  beneficiary_id uuid not null references profiles(id),
  role text not null check (role in ('lead_agent', 'co_agent', 'listing_agent', 'referrer', 'agency', 'inspection_agent')),
  pct numeric(5,2) not null check (pct > 0 and pct <= 100),
  amount_kobo bigint not null,
  accepted_at timestamptz,
  unique (agreement_id, beneficiary_id, role)
);
-- Ledger (append-only by convention: changes are new rows or status moves with an audit note).
create table if not exists commission_entries (
  id uuid primary key default gen_random_uuid(),
  agreement_id uuid not null references commission_agreements(id) on delete cascade,
  split_id uuid references commission_splits(id) on delete set null,
  beneficiary_id uuid not null references profiles(id),
  amount_kobo bigint not null,
  status text not null default 'estimated' check (status in ('estimated', 'pending_approval', 'approved', 'payable', 'processing', 'paid', 'disputed', 'reversed')),
  settled_via text check (settled_via is null or settled_via in ('rentcreeb', 'private_evidence')),
  evidence_path text,
  paid_at timestamptz,
  note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists commission_entries_beneficiary_idx on commission_entries (beneficiary_id, status);
alter table payments drop constraint if exists payments_purpose_check;
alter table payments add constraint payments_purpose_check
  check (purpose in ('inspection', 'subscription', 'rent', 'rentsave', 'job_escrow', 'job_topup', 'bill', 'utility', 'wallet_topup',
                     'nin_verification', 'shortlet', 'promotion', 'commission'));
alter table payments add column if not exists commission_agreement_id uuid references commission_agreements(id);
alter table escrows drop constraint if exists escrows_kind_check;
alter table escrows add constraint escrows_kind_check check (kind in ('inspection', 'job', 'shortlet', 'commission'));
alter table escrows add column if not exists commission_agreement_id uuid references commission_agreements(id);

-- ───────── Collaboration ─────────
create table if not exists agent_collaborations (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('property_share', 'customer_referral', 'co_broke', 'inspection_help', 'developer_partnership', 'agency_partnership', 'shortlet_referral')),
  initiator_id uuid not null references profiles(id),
  partner_id uuid not null references profiles(id),
  property_id uuid references properties(id) on delete set null,
  lead_id uuid references agent_leads(id) on delete set null,
  initiator_role text, partner_role text,
  lead_owner text not null default 'initiator' check (lead_owner in ('initiator', 'partner', 'shared')),
  initiator_pct numeric(5,2), partner_pct numeric(5,2), referral_fee_kobo bigint,
  confidential boolean not null default true,
  customer_contact text not null default 'through_owner' check (customer_contact in ('through_owner', 'direct')),
  terms text,
  expires_at date,
  status text not null default 'proposed' check (status in ('proposed', 'accepted', 'declined', 'cancelled', 'completed', 'disputed')),
  accepted_at timestamptz, cancelled_reason text,
  created_at timestamptz not null default now(),
  check (initiator_id <> partner_id)
);
create index if not exists agent_collab_parties_idx on agent_collaborations (initiator_id, partner_id, status);

-- Developer sales partners (spec §17).
create table if not exists developer_partners (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references dev_projects(id) on delete cascade,
  agent_id uuid not null references profiles(id) on delete cascade,
  status text not null default 'requested' check (status in ('requested', 'approved', 'rejected', 'ended')),
  commission_pct numeric(5,2),
  note text,
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  unique (project_id, agent_id)
);
create table if not exists project_prospects (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references dev_projects(id) on delete cascade,
  agent_id uuid not null references profiles(id) on delete cascade,
  name text not null, phone text, email text, unit_interest text, budget_kobo bigint,
  status text not null default 'registered' check (status in ('registered', 'contacted', 'reserved', 'sold', 'lost')),
  created_at timestamptz not null default now()
);

-- ───────── Contacts (relationship database) ─────────
create table if not exists agent_contacts (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references profiles(id) on delete cascade,
  category text not null check (category in ('landlord', 'developer', 'manager', 'agent', 'buyer', 'tenant', 'investor', 'corporate')),
  name text not null, phone text, email text, company text, notes text,
  user_id uuid references profiles(id) on delete set null,
  birthday date, lease_end date,
  created_at timestamptz not null default now()
);

-- ───────── Reviews (agent categories) and awards ─────────
alter table reviews add column if not exists professionalism int check (professionalism is null or professionalism between 1 and 5);
alter table reviews add column if not exists communication int check (communication is null or communication between 1 and 5);
alter table reviews add column if not exists accuracy int check (accuracy is null or accuracy between 1 and 5);
alter table reviews add column if not exists punctuality int check (punctuality is null or punctuality between 1 and 5);
alter table reviews add column if not exists transparency int check (transparency is null or transparency between 1 and 5);
alter table reviews add column if not exists knowledge int check (knowledge is null or knowledge between 1 and 5);
alter table reviews add column if not exists transaction_id uuid references property_transactions(id) on delete set null;
alter table reviews alter column property_id drop not null;

create table if not exists agent_awards (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references profiles(id) on delete cascade,
  award text not null check (award in ('agent_of_the_month', 'top_rental_agent', 'top_sales_agent', 'best_customer_experience', 'best_commercial_agent',
    'most_reliable_agent', 'top_agency', 'rising_agent', 'best_developer_partner', 'highest_retention')),
  period text not null, note text, awarded_by uuid references profiles(id), revoked_at timestamptz,
  created_at timestamptz not null default now(),
  unique (agent_id, award, period)
);

-- ───────── Academy for agents ─────────
alter table academy_courses add column if not exists audience text not null default 'artisan';
alter table academy_courses drop constraint if exists academy_courses_audience_check;
alter table academy_courses add constraint academy_courses_audience_check check (audience in ('artisan', 'agent', 'all'));
do $$ declare c text; begin
  for c in select conname from pg_constraint where conrelid = 'academy_courses'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%module%' loop
    execute format('alter table academy_courses drop constraint %I', c);
  end loop;
end $$;
alter table academy_courses add constraint academy_courses_module_check check (module in ('customer_service', 'business', 'technical', 'safety', 'digital', 'quotation', 'finance', 'marketing', 'quality', 'compliance',
  'negotiation', 'documentation', 'leasing', 'ethics', 'fraud_prevention', 'photography', 'investment', 'crm'));
insert into academy_courses (slug, module, audience, title, summary, body, minutes, quiz, sort_order) values
 ('agent-fraud-prevention', 'fraud_prevention', 'agent', 'Spotting property fraud', 'Protect customers and your name from fake listings and payment scams.',
  E'1. Never list a property without written authority from the owner or their manager; upload it to the listing.\n2. Confirm the property is still available before every inspection.\n3. Never ask customers to pay into personal accounts while claiming RentCreeb protection.\n4. Be suspicious of owners who refuse inspection, are abroad and "urgent", or offer prices far below the area.\n5. Report suspicious listings and payment requests in the app.',
  7, '[{"q":"Before listing a property you must have…","options":["A nice photo","Written authority from the owner","A buyer ready"],"answer":1},{"q":"A customer is asked to pay into a personal account. You…","options":["Allow it","Stop and report it","Ignore it"],"answer":1}]', 20),
 ('agent-lead-conversion', 'crm', 'agent', 'Turning enquiries into deals', 'Fast replies, qualified leads and clear next steps.',
  E'1. Reply to every new enquiry within an hour; speed wins most leads.\n2. Qualify: budget, location, timeline, must-haves.\n3. Save the requirement so RentCreeb can match new listings for you.\n4. Always agree the next step and set a follow-up date.\n5. After each inspection, record feedback and the next action.',
  6, '[{"q":"What should you save after qualifying a lead?","options":["Nothing","Their requirement for matching","Their bank details"],"answer":1}]', 21),
 ('agent-negotiation', 'negotiation', 'agent', 'Negotiating offers properly', 'Offers, counter-offers and owner approval in writing.',
  E'1. Put every offer in the app with amount, terms and expiry.\n2. Only the owner (or their representative) can accept; never mark an offer accepted yourself.\n3. Record counter-offers so the history is clear.\n4. Agree the commission and any split before the deal reaches payment.',
  6, '[{"q":"Who can accept an offer?","options":["The agent","The owner or their representative","Anyone"],"answer":1}]', 22),
 ('agent-listing-photos', 'photography', 'agent', 'Listing photos that sell', 'Clear, honest photos and video.',
  E'1. Shoot in daylight, wide angle, from corners.\n2. Show every room, the kitchen, bathrooms, the compound and the street.\n3. Never use photos of another property.\n4. Add a short walkthrough video.\n5. Keep important details visible; watermarks must not hide defects.',
  5, '[]', 23),
 ('agent-ethics', 'ethics', 'agent', 'Real estate ethics', 'Honesty about fees, condition and availability.',
  E'1. Disclose every fee up front: rent, service charge, agency, legal, caution.\n2. Describe the condition honestly, including defects.\n3. Keep customer information private.\n4. Never claim a licence or membership you can’t prove.',
  5, '[]', 24)
on conflict (slug) do nothing;

-- ───────── Agent plans: limits from the spec (§19), configurable by admins ─────────
update subscription_plans set limits = limits || '{"listings":5,"seats":1,"crm":"none","templates":0}'::jsonb where code = 'agent_free';
update subscription_plans set limits = limits || '{"listings":20,"seats":1,"crm":"basic","templates":5}'::jsonb where code = 'agent_starter';
update subscription_plans set limits = limits || '{"listings":75,"seats":3,"crm":"full","templates":30,"pro":true}'::jsonb where code = 'agent_pro';
update subscription_plans set limits = limits || '{"listings":250,"seats":6,"crm":"full","templates":100,"pro":true,"business":true}'::jsonb where code = 'agent_business';
update subscription_plans set limits = limits || '{"crm":"full","pro":true,"business":true}'::jsonb where code = 'agent_enterprise';

notify pgrst, 'reload schema';
