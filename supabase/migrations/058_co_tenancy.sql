-- 058 Co-Tenancy: a shared-accommodation marketplace and tenancy manager, kept as its own domain beside ordinary
-- listings and tenancies (it references them, never changes them).
--
-- Three arrangements, never treated as the same thing:
--   existing_tenant    a tenant with a home offers a room. Publishing needs proof that the arrangement is permitted
--                      (the landlord approves in the app, or RentCreeb reviews an uploaded consent).
--   joint_acquisition  people with no home yet form a group, agree a budget and apply for a place together.
--   landlord_managed   an owner or authorised manager lets rooms individually under an approved shared-living setup.
--
-- Two legal structures for the agreement: joint_tenancy (all named tenants) and approved_occupancy (the primary tenant
-- stays the tenant; the occupant joins with the landlord's consent). A room_licence is the landlord-managed form.
-- Every person has their own recorded obligations; one person paying never marks the home as paid. Money paid online
-- is credited to the named payee's wallet (collect and remit, as in Property OS); offline payments count only once the
-- payee confirms. Sensitive identity data is never stored here: identity comes from the existing NIN verification.
-- Re-runnable.

-- ───────── Listings ─────────
create table if not exists co_tenancy_listings (
  id uuid primary key default gen_random_uuid(),
  creator_id uuid not null references profiles(id) on delete cascade,
  model text not null check (model in ('existing_tenant', 'joint_acquisition', 'landlord_managed')),
  source text not null default 'new' check (source in ('rentcreeb_property', 'my_tenancy', 'new')),
  property_id uuid references properties(id) on delete set null,
  tenancy_id uuid references tenancies(id) on delete set null,
  landlord_id uuid references profiles(id) on delete set null,           -- owner / authorised manager on RentCreeb, if any
  structure text not null default 'approved_occupancy' check (structure in ('joint_tenancy', 'approved_occupancy', 'room_licence')),
  is_replacement boolean not null default false,
  replaces_member_id uuid,                                                -- FK added below (co_tenancy_members)
  title text not null check (char_length(title) between 5 and 120),
  description text check (char_length(description) <= 4000),
  address text check (char_length(address) <= 300),                     -- private: shown only to accepted people
  state text not null default 'Lagos', lga text, neighbourhood text,
  property_type text not null default 'apartment',
  bedrooms int check (bedrooms between 0 and 30), bathrooms int check (bathrooms between 0 and 30),
  photos text[] not null default '{}',
  -- Money (kobo). Contributions are set per room, never assumed to be an even split.
  total_rent_kobo bigint check (total_rent_kobo is null or total_rent_kobo >= 0),
  creator_share_kobo bigint check (creator_share_kobo is null or creator_share_kobo >= 0),
  budget_min_kobo bigint check (budget_min_kobo is null or budget_min_kobo >= 0),     -- joint acquisition: per person
  budget_max_kobo bigint check (budget_max_kobo is null or budget_max_kobo >= 0),
  frequency text not null default 'yearly' check (frequency in ('monthly', 'quarterly', 'yearly')),
  agency_fee_kobo bigint not null default 0 check (agency_fee_kobo >= 0),
  agreement_fee_kobo bigint not null default 0 check (agreement_fee_kobo >= 0),
  utilities_note text check (char_length(utilities_note) <= 500),
  maintenance_note text check (char_length(maintenance_note) <= 500),
  electricity text check (electricity is null or electricity in ('prepaid_meter', 'shared_meter', 'included', 'separate', 'other')),
  water text check (water is null or water in ('borehole', 'public_supply', 'included', 'buy_water', 'other')),
  rent_payee text not null default 'landlord' check (rent_payee in ('landlord', 'primary_tenant')),
  -- Household (transparent; never a basis for unlawful discrimination).
  household jsonb not null default '{}'::jsonb,     -- { smoking, pets, visitors, wfh, cleaning, kitchen, sharedExpenses, noise, notes }
  gender_preference text not null default 'any' check (gender_preference in ('any', 'male', 'female')),
  furnished boolean,
  move_in_from date, min_stay_months int check (min_stay_months is null or min_stay_months between 1 and 120),
  tenancy_ends_on date,                             -- remaining term of the current tenancy (existing / replacement)
  occupancy_limit int check (occupancy_limit is null or occupancy_limit between 1 and 50),
  areas text[] not null default '{}',               -- joint acquisition: target areas
  -- Permission (spec §5E): a tenant may not introduce a rent-paying occupant without evidence that it is allowed.
  permission_basis text check (permission_basis is null or permission_basis in ('owner', 'manager_authorization', 'landlord_approval', 'landlord_consent_document', 'not_required')),
  permission_status text not null default 'not_submitted' check (permission_status in ('not_submitted', 'pending', 'approved', 'rejected', 'not_required')),
  permission_doc_path text,                         -- private storage (user-docs/<creator>/…)
  permission_note text,
  rules_accepted_at timestamptz,
  status text not null default 'draft' check (status in ('draft', 'pending_verification', 'pending_landlord_approval', 'published', 'application_in_progress', 'reserved', 'occupied', 'fully_occupied', 'suspended', 'expired', 'cancelled')),
  status_note text,
  featured_until timestamptz,
  views int not null default 0,
  published_at timestamptz, expires_at timestamptz,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create index if not exists co_listings_feed on co_tenancy_listings (status, state, lga, published_at desc);
create index if not exists co_listings_creator on co_tenancy_listings (creator_id, created_at desc);
create index if not exists co_listings_landlord on co_tenancy_listings (landlord_id) where landlord_id is not null;
alter table co_tenancy_listings enable row level security;

create table if not exists co_tenancy_rooms (
  id uuid primary key default gen_random_uuid(),
  listing_id uuid not null references co_tenancy_listings(id) on delete cascade,
  name text not null check (char_length(name) between 2 and 80),
  arrangement text not null default 'private' check (arrangement in ('private', 'shared')),
  bathroom text not null default 'shared' check (bathroom in ('private', 'shared')),
  furnished boolean not null default false,
  wardrobe boolean not null default false, air_conditioning boolean not null default false, storage boolean not null default false,
  shared_facilities text[] not null default '{}',
  photos text[] not null default '{}',
  rent_kobo bigint not null check (rent_kobo >= 0),               -- the incoming person's rent per period
  deposit_kobo bigint not null default 0 check (deposit_kobo >= 0),
  available_from date,
  status text not null default 'available' check (status in ('available', 'reserved', 'occupied', 'unavailable')),
  position int not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists co_rooms_listing on co_tenancy_rooms (listing_id, position);
alter table co_tenancy_rooms enable row level security;

-- Personal compatibility profile, disclosed by the person. No sensitive characteristics.
create table if not exists co_tenancy_preferences (
  user_id uuid primary key references profiles(id) on delete cascade,
  work_schedule text check (work_schedule is null or work_schedule in ('day', 'night', 'shifts', 'remote', 'student', 'flexible')),
  cleanliness int check (cleanliness between 1 and 5),
  noise_tolerance int check (noise_tolerance between 1 and 5),
  visitors int check (visitors between 1 and 5),                   -- 1 rarely … 5 often
  shared_expenses text check (shared_expenses is null or shared_expenses in ('split_equally', 'by_usage', 'separate', 'flexible')),
  smoking text check (smoking is null or smoking in ('no', 'outside_only', 'yes')),
  pets text check (pets is null or pets in ('none', 'has_pets', 'ok_with_pets', 'no_pets_please')),
  cooking text check (cooking is null or cooking in ('rarely', 'sometimes', 'often')),
  sleep text check (sleep is null or sleep in ('early', 'late', 'varies')),
  -- Search preferences for matching.
  budget_max_kobo bigint, areas text[] not null default '{}', move_in_from date, stay_months int,
  wants_private_bathroom boolean,
  updated_at timestamptz not null default now()
);
alter table co_tenancy_preferences enable row level security;

-- ───────── Groups: a joint search group or a household living together ─────────
create table if not exists co_tenancy_groups (
  id uuid primary key default gen_random_uuid(),
  listing_id uuid references co_tenancy_listings(id) on delete set null,
  kind text not null default 'household' check (kind in ('household', 'search_group')),
  name text not null check (char_length(name) between 2 and 120),
  lead_id uuid not null references profiles(id) on delete cascade,
  landlord_id uuid references profiles(id) on delete set null,
  property_id uuid references properties(id) on delete set null,
  tenancy_id uuid references tenancies(id) on delete set null,
  target_property_id uuid references properties(id) on delete set null,   -- search group: the home applied for
  structure text not null default 'approved_occupancy' check (structure in ('joint_tenancy', 'approved_occupancy', 'room_licence')),
  frequency text not null default 'yearly' check (frequency in ('monthly', 'quarterly', 'yearly')),
  total_rent_kobo bigint,
  start_date date, end_date date,
  max_members int check (max_members is null or max_members between 2 and 20),
  status text not null default 'forming' check (status in ('forming', 'searching', 'applied', 'pending_agreement', 'pending_payment', 'pending_activation', 'active', 'exit_requested', 'replacement_pending', 'notice_period', 'terminated', 'completed')),
  house_rules text check (char_length(house_rules) <= 4000),
  renewal jsonb,                                    -- { proposedEnd, proposedBy, accepted: [userIds], declinedBy, at }
  renewal_reminders_sent int[] not null default '{}',
  activated_at timestamptz, closed_at timestamptz,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create index if not exists co_groups_listing on co_tenancy_groups (listing_id);
create index if not exists co_groups_landlord on co_tenancy_groups (landlord_id) where landlord_id is not null;
alter table co_tenancy_groups enable row level security;

create table if not exists co_tenancy_members (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references co_tenancy_groups(id) on delete cascade,
  user_id uuid not null references profiles(id) on delete cascade,
  room_id uuid references co_tenancy_rooms(id) on delete set null,
  application_id uuid,
  role text not null default 'co_tenant' check (role in ('lead', 'primary_tenant', 'co_tenant', 'occupant')),
  share_kobo bigint not null default 0 check (share_kobo >= 0),     -- rent per period
  deposit_kobo bigint not null default 0 check (deposit_kobo >= 0),
  status text not null default 'pending' check (status in ('pending', 'active', 'exiting', 'left', 'removed')),
  starts_on date, left_on date,
  joined_at timestamptz not null default now()
);
create unique index if not exists co_members_one on co_tenancy_members (group_id, user_id) where status in ('pending', 'active', 'exiting');
create index if not exists co_members_user on co_tenancy_members (user_id, status);
alter table co_tenancy_members enable row level security;
alter table co_tenancy_listings drop constraint if exists co_tenancy_listings_replaces_member_id_fkey;
alter table co_tenancy_listings add constraint co_tenancy_listings_replaces_member_id_fkey foreign key (replaces_member_id) references co_tenancy_members(id) on delete set null;
alter table co_tenancy_listings add column if not exists group_id uuid references co_tenancy_groups(id) on delete set null;

-- ───────── Applications and viewings ─────────
create table if not exists co_tenancy_applications (
  id uuid primary key default gen_random_uuid(),
  listing_id uuid not null references co_tenancy_listings(id) on delete cascade,
  room_id uuid references co_tenancy_rooms(id) on delete set null,
  applicant_id uuid not null references profiles(id) on delete cascade,
  status text not null default 'submitted' check (status in ('draft', 'submitted', 'pending_verification', 'under_review', 'viewing_requested', 'viewing_completed', 'pending_landlord_approval', 'accepted', 'rejected', 'withdrawn', 'expired')),
  intro text check (char_length(intro) <= 1500),
  move_in_date date, stay_months int check (stay_months is null or stay_months between 1 and 120),
  occupation text, employer text,
  employment_status text check (employment_status is null or employment_status in ('employed', 'self_employed', 'business_owner', 'student', 'unemployed', 'retired', 'other')),
  income_band text check (income_band is null or income_band in ('under_100k', '100k_250k', '250k_500k', '500k_1m', 'over_1m', 'prefer_not')),
  can_afford boolean,
  answers jsonb not null default '{}'::jsonb,     -- compatibility answers (same keys as co_tenancy_preferences)
  emergency_contact jsonb,                         -- { name, phone, relation } — shown to the household only after acceptance
  documents text[] not null default '{}',          -- private paths (user-docs/<applicant>/…), shared with the reviewers only
  consent_at timestamptz,                          -- explicit consent to share this application with the reviewers
  decision_note text, decided_by uuid references profiles(id) on delete set null, decided_at timestamptz,
  landlord_note text, landlord_decided_at timestamptz,
  conversation_id uuid,
  is_replacement boolean not null default false,
  last_activity_at timestamptz not null default now(),
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create unique index if not exists co_apps_one_live on co_tenancy_applications (listing_id, applicant_id)
  where status not in ('rejected', 'withdrawn', 'expired');
create index if not exists co_apps_applicant on co_tenancy_applications (applicant_id, created_at desc);
create index if not exists co_apps_listing on co_tenancy_applications (listing_id, status);
alter table co_tenancy_applications enable row level security;
alter table co_tenancy_members drop constraint if exists co_tenancy_members_application_id_fkey;
alter table co_tenancy_members add constraint co_tenancy_members_application_id_fkey foreign key (application_id) references co_tenancy_applications(id) on delete set null;

create table if not exists co_tenancy_viewings (
  id uuid primary key default gen_random_uuid(),
  application_id uuid not null references co_tenancy_applications(id) on delete cascade,
  requested_by uuid not null references profiles(id) on delete cascade,
  proposed_at timestamptz not null,
  method text not null default 'in_person' check (method in ('in_person', 'video')),
  message text check (char_length(message) <= 500),
  status text not null default 'requested' check (status in ('requested', 'accepted', 'declined', 'rescheduled', 'completed', 'cancelled')),
  counter_at timestamptz, response_note text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create index if not exists co_viewings_app on co_tenancy_viewings (application_id, created_at desc);
alter table co_tenancy_viewings enable row level security;

-- ───────── Approvals (landlord / manager / RentCreeb) ─────────
create table if not exists co_tenancy_approvals (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('listing_permission', 'occupant', 'replacement', 'joint_application', 'exit')),
  listing_id uuid references co_tenancy_listings(id) on delete cascade,
  application_id uuid references co_tenancy_applications(id) on delete cascade,
  group_id uuid references co_tenancy_groups(id) on delete cascade,
  requested_by uuid not null references profiles(id) on delete cascade,
  approver_id uuid references profiles(id) on delete set null,     -- null: RentCreeb reviews (uploaded consent)
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected', 'cancelled')),
  note text, decided_by uuid references profiles(id) on delete set null, decided_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists co_approvals_approver on co_tenancy_approvals (approver_id, status);
create index if not exists co_approvals_queue on co_tenancy_approvals (status, created_at) where approver_id is null;
alter table co_tenancy_approvals enable row level security;

-- ───────── Agreements and signatures ─────────
create table if not exists co_tenancy_agreements (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references co_tenancy_groups(id) on delete cascade,
  version int not null default 1,
  structure text not null check (structure in ('joint_tenancy', 'approved_occupancy', 'room_licence')),
  title text not null,
  fields jsonb not null,                           -- parties, address, dates, contributions, deposit, notice …
  clauses jsonb not null,                          -- [{ heading, body }]
  content_hash text not null,
  status text not null default 'sent' check (status in ('sent', 'signed', 'superseded', 'void')),
  created_by uuid not null references profiles(id) on delete cascade,
  signed_at timestamptz,
  created_at timestamptz not null default now(),
  unique (group_id, version)
);
alter table co_tenancy_agreements enable row level security;

create table if not exists co_tenancy_signatures (
  id uuid primary key default gen_random_uuid(),
  agreement_id uuid not null references co_tenancy_agreements(id) on delete cascade,
  user_id uuid not null references profiles(id) on delete cascade,
  party_role text not null check (party_role in ('landlord', 'primary_tenant', 'co_tenant', 'occupant')),
  signature text, signed_at timestamptz,
  meta jsonb,                                      -- { ip, userAgent, hash, method }
  unique (agreement_id, user_id)
);
alter table co_tenancy_signatures enable row level security;

-- ───────── Money: obligations, payments, shared expenses ─────────
create table if not exists co_tenancy_obligations (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references co_tenancy_groups(id) on delete cascade,
  member_id uuid references co_tenancy_members(id) on delete set null,
  user_id uuid not null references profiles(id) on delete cascade,      -- who owes it
  payee_id uuid references profiles(id) on delete set null,             -- who receives it (null = RentCreeb's own fee)
  kind text not null check (kind in ('rent', 'deposit', 'agency_fee', 'agreement_fee', 'utility', 'maintenance', 'platform_fee', 'replacement_fee', 'other')),
  label text not null,
  amount_kobo bigint not null check (amount_kobo > 0),
  paid_kobo bigint not null default 0 check (paid_kobo >= 0),
  due_date date not null,
  period_start date, period_end date,
  required_for_activation boolean not null default false,
  status text not null default 'due' check (status in ('due', 'partially_paid', 'paid', 'overdue', 'waived', 'cancelled')),
  reminders_sent int[] not null default '{}',
  created_at timestamptz not null default now()
);
create index if not exists co_obligations_group on co_tenancy_obligations (group_id, due_date);
create index if not exists co_obligations_user on co_tenancy_obligations (user_id, status);
create unique index if not exists co_obligations_one_period on co_tenancy_obligations (member_id, kind, period_start) where kind = 'rent' and period_start is not null and status <> 'cancelled';
alter table co_tenancy_obligations enable row level security;

create table if not exists co_tenancy_payments (
  id uuid primary key default gen_random_uuid(),
  obligation_id uuid not null references co_tenancy_obligations(id) on delete cascade,
  payer_id uuid not null references profiles(id) on delete cascade,
  amount_kobo bigint not null check (amount_kobo > 0),
  source text not null check (source in ('rentcreeb', 'offline')),
  status text not null default 'pending' check (status in ('pending', 'confirmed', 'rejected')),
  payment_id uuid unique references payments(id) on delete set null,
  method text, reference text, note text, evidence_path text,
  confirmed_by uuid references profiles(id) on delete set null, confirmed_at timestamptz, reject_reason text,
  created_at timestamptz not null default now()
);
create index if not exists co_payments_obligation on co_tenancy_payments (obligation_id);
alter table co_tenancy_payments enable row level security;

create table if not exists co_tenancy_expenses (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references co_tenancy_groups(id) on delete cascade,
  created_by uuid not null references profiles(id) on delete cascade,
  title text not null check (char_length(title) between 2 and 120),
  category text not null default 'other' check (category in ('electricity', 'water', 'internet', 'gas', 'cleaning', 'security', 'waste', 'repairs', 'groceries', 'other')),
  amount_kobo bigint not null check (amount_kobo > 0),
  incurred_on date not null default current_date,
  shares jsonb not null default '[]'::jsonb,       -- [{ userId, shareKobo, settled, settledAt }]
  receipt_url text,
  status text not null default 'open' check (status in ('open', 'settled', 'disputed', 'cancelled')),
  created_at timestamptz not null default now()
);
create index if not exists co_expenses_group on co_tenancy_expenses (group_id, incurred_on desc);
alter table co_tenancy_expenses enable row level security;

-- ───────── Exit and replacement ─────────
create table if not exists co_tenancy_exit_requests (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references co_tenancy_groups(id) on delete cascade,
  member_id uuid not null references co_tenancy_members(id) on delete cascade,
  user_id uuid not null references profiles(id) on delete cascade,
  departure_date date not null,
  reason text not null check (char_length(reason) between 3 and 1000),
  wants_replacement boolean not null default false,
  status text not null default 'submitted' check (status in ('submitted', 'notice_period', 'replacement_search', 'replacement_pending', 'completed', 'cancelled')),
  outstanding_kobo bigint not null default 0,
  settlement jsonb,                                -- what is still owed under the agreement, computed at submission
  acknowledged_by uuid references profiles(id) on delete set null, acknowledged_at timestamptz,
  closed_at timestamptz,
  created_at timestamptz not null default now()
);
create unique index if not exists co_exits_one_open on co_tenancy_exit_requests (member_id) where status not in ('completed', 'cancelled');
alter table co_tenancy_exit_requests enable row level security;

create table if not exists co_tenancy_replacements (
  id uuid primary key default gen_random_uuid(),
  exit_request_id uuid not null references co_tenancy_exit_requests(id) on delete cascade,
  listing_id uuid references co_tenancy_listings(id) on delete set null,
  application_id uuid references co_tenancy_applications(id) on delete set null,
  incoming_user_id uuid references profiles(id) on delete set null,
  status text not null default 'searching' check (status in ('searching', 'candidate', 'landlord_pending', 'agreement_pending', 'completed', 'cancelled')),
  starts_on date,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
alter table co_tenancy_replacements enable row level security;

-- ───────── Disputes, reports, household board, audit ─────────
create table if not exists co_tenancy_disputes (
  id uuid primary key default gen_random_uuid(),
  ref text not null unique,
  kind text not null default 'dispute' check (kind in ('dispute', 'report_listing', 'report_user', 'unauthorized_subletting', 'payment', 'safety')),
  listing_id uuid references co_tenancy_listings(id) on delete set null,
  group_id uuid references co_tenancy_groups(id) on delete set null,
  raised_by uuid not null references profiles(id) on delete cascade,
  against_user_id uuid references profiles(id) on delete set null,
  category text,
  description text not null check (char_length(description) between 5 and 3000),
  evidence text[] not null default '{}',
  amount_kobo bigint,
  status text not null default 'open' check (status in ('open', 'investigating', 'resolved', 'dismissed')),
  resolution text, handled_by uuid references profiles(id) on delete set null, resolved_at timestamptz,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create index if not exists co_disputes_status on co_tenancy_disputes (status, created_at);
alter table co_tenancy_disputes enable row level security;

create table if not exists co_tenancy_blocks (
  blocker_id uuid not null references profiles(id) on delete cascade,
  blocked_id uuid not null references profiles(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (blocker_id, blocked_id)
);
alter table co_tenancy_blocks enable row level security;

create table if not exists co_tenancy_posts (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references co_tenancy_groups(id) on delete cascade,
  author_id uuid not null references profiles(id) on delete cascade,
  body text not null check (char_length(body) between 1 and 2000),
  photos text[] not null default '{}',
  created_at timestamptz not null default now()
);
create index if not exists co_posts_group on co_tenancy_posts (group_id, created_at desc);
alter table co_tenancy_posts enable row level security;

create table if not exists co_tenancy_activity_logs (
  id bigint generated always as identity primary key,
  listing_id uuid, application_id uuid, group_id uuid,
  actor_id uuid references profiles(id) on delete set null,
  action text not null,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists co_logs_group on co_tenancy_activity_logs (group_id, created_at desc);
create index if not exists co_logs_listing on co_tenancy_activity_logs (listing_id, created_at desc);
alter table co_tenancy_activity_logs enable row level security;

-- ───────── Payments and chat ─────────
alter table payments drop constraint if exists payments_purpose_check;
do $$ declare p text[]; begin
  select coalesce(array_agg(distinct purpose), '{}') into p from payments;
  execute format('alter table payments add constraint payments_purpose_check check (purpose = any (%L::text[]))',
    (select array_agg(distinct x) from unnest(p || array['inspection','subscription','rent','rentsave','job_escrow','job_topup','bill','utility','wallet_topup','nin_verification','shortlet','promotion','commission','dev_reservation','dev_installment','cotenancy']::text[]) x));
end $$;
alter table payments add column if not exists cotenancy_obligation_id uuid references co_tenancy_obligations(id) on delete set null;

do $$ declare c text[]; begin
  select coalesce(array_agg(distinct context_type), '{}') into c from conversations;
  alter table conversations drop constraint if exists conversations_context_type_check;
  execute format('alter table conversations add constraint conversations_context_type_check check (context_type = any (%L::text[]))',
    (select array_agg(distinct x) from unnest(c || array['booking','job','support','roommate','property','project','shortlet','cotenancy']::text[]) x));
end $$;

-- Apply a confirmed payment to an obligation atomically (no lost updates when two payments land together).
create or replace function co_tenancy_apply_payment(p_obligation uuid, p_amount bigint) returns co_tenancy_obligations
language plpgsql security definer set search_path = public as $$
declare o co_tenancy_obligations;
begin
  if p_amount <= 0 then raise exception 'amount must be positive'; end if;
  update co_tenancy_obligations
     set paid_kobo = least(amount_kobo, paid_kobo + p_amount),
         status = case when paid_kobo + p_amount >= amount_kobo then 'paid' else 'partially_paid' end
   where id = p_obligation and status not in ('waived', 'cancelled')
   returning * into o;
  return o;
end $$;
revoke execute on function co_tenancy_apply_payment(uuid, bigint) from public, anon, authenticated;