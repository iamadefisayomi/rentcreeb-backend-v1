-- 046: Plans for every role (Commercial & Ecosystem Master Plan, Section 30 launch pricing).
--
-- One plans table for every audience: agent, landlord, manager (estate managers), developer, investor, shortlet host and
-- artisan. Every audience has a free plan, so nobody is locked out; paid plans add capacity, seats, automation, analytics
-- and (for hosts) a lower booking commission. Annual price = 10 × monthly (two months free).
--
-- subscriptions.agent_id is the subscriber (any role); the name is kept so existing code and foreign keys keep working.
-- A user can hold one active subscription per audience (e.g. a landlord plan and a shortlet host plan).
-- Re-runnable.

alter table subscription_plans add column if not exists audience text not null default 'agent';
alter table subscription_plans drop constraint if exists subscription_plans_audience_check;
alter table subscription_plans add constraint subscription_plans_audience_check
  check (audience in ('agent', 'landlord', 'manager', 'developer', 'investor', 'host', 'artisan'));
alter table subscription_plans add column if not exists code text;
create unique index if not exists subscription_plans_code_key on subscription_plans (code);
alter table subscription_plans add column if not exists yearly_price_kobo bigint check (yearly_price_kobo is null or yearly_price_kobo >= 0);
-- Capacity and allowances: {listings, properties, units, projects, seats, extraUnitKobo, promoCredits, analyticsMonths}; null / missing = unlimited.
alter table subscription_plans add column if not exists limits jsonb not null default '{}';
alter table subscription_plans add column if not exists features text[] not null default '{}';
alter table subscription_plans add column if not exists commission_pct numeric(5, 2) check (commission_pct is null or commission_pct between 0 and 30);
alter table subscription_plans add column if not exists contact_sales boolean not null default false; -- Enterprise / custom: no self-checkout
alter table subscription_plans alter column listing_limit drop not null;

-- Paid extra units (property managers: price per unit per month on top of the plan's included units).
alter table subscriptions add column if not exists extra_units int not null default 0 check (extra_units >= 0);
create index if not exists subscriptions_user_status_idx on subscriptions (agent_id, status, expires_at desc);

-- Old agent plans (Starter ₦20k / Pro ₦35k / Elite ₦80k): no longer sold; anyone on one keeps it until it ends.
update subscription_plans set code = coalesce(code, 'legacy_' || lower(name)), audience = 'agent', active = false
where code is null and name in ('Starter', 'Pro', 'Elite');

-- Section 30 launch prices (kobo). "on conflict do nothing": re-running only adds missing plans, so prices an admin
-- changes later in the dashboard are never overwritten.
insert into subscription_plans (code, audience, name, price_kobo, yearly_price_kobo, interval_days, listing_limit, analytics, priority_support,
                                description, sort_order, limits, features, commission_pct, contact_sales, active)
values
  -- Agents (Agent CRM)
  ('agent_free',       'agent', 'Free Agent',      0,       0,        30, 5,    'basic', false, 'Basic profile, enquiries and lead inbox', 10,
    '{"listings":5,"seats":1,"analyticsMonths":3}', array['5 active listings','Basic profile and enquiries','Lead inbox'], null, false, true),
  ('agent_starter',    'agent', 'Agent Starter',   300000,  3000000,  30, 20,   'basic', false, 'Inbox, viewing calendar and basic client records', 11,
    '{"listings":20,"seats":1,"analyticsMonths":6}', array['20 active listings','Lead inbox and viewing calendar','Basic client records'], null, false, true),
  ('agent_pro',        'agent', 'Agent Pro',       500000,  5000000,  30, 75,   'full',  true,  'CRM, reminders, analytics and promotional allowance', 12,
    '{"listings":75,"seats":1,"analyticsMonths":24,"promoCredits":3}', array['75 active listings','CRM, pipeline and reminders','Full analytics','3 listing boosts every month','Priority support'], null, false, true),
  ('agent_business',   'agent', 'Agent Business',  1000000, 10000000, 30, 250,  'full',  true,  'Team seats, lead allocation and advanced reporting', 13,
    '{"listings":250,"seats":5,"analyticsMonths":24,"promoCredits":10}', array['250 active listings','5 team seats and lead allocation','Advanced reporting','10 listing boosts every month','Priority support'], null, false, true),
  ('agent_enterprise', 'agent', 'Agency / Enterprise', 0,   0,        30, null, 'full',  true,  'Branches, negotiated capacity, seats and integrations', 14,
    '{}', array['Branches and negotiated listing capacity','Custom seats and integrations','Dedicated reporting'], null, true, true),

  -- Landlords (RentCreeb Owner)
  ('landlord_free',         'landlord', 'Free',         0,       0,        30, null, 'basic', false, 'Basic listing, enquiries and tenant records', 20,
    '{"properties":1,"units":2,"seats":1}', array['1 property, up to 2 units','Basic listing and enquiries','Tenant records'], null, false, true),
  ('landlord_starter',      'landlord', 'Starter',      200000,  2000000,  30, null, 'basic', false, 'Rent tracking, basic reminders and receipts', 21,
    '{"properties":3,"seats":1}', array['Up to 3 properties','Rent tracking and receipts','Basic rent reminders'], null, false, true),
  ('landlord_growth',       'landlord', 'Growth',       500000,  5000000,  30, null, 'full',  false, 'Full rent records, maintenance and tenant management', 22,
    '{"properties":10,"seats":1}', array['Up to 10 properties','Full rent records and arrears','Maintenance and tenant management'], null, false, true),
  ('landlord_professional', 'landlord', 'Professional', 1000000, 10000000, 30, null, 'full',  true,  'Advanced reports, automation and team seats', 23,
    '{"properties":30,"seats":5}', array['Up to 30 properties','Advanced reports and automation','Up to 5 team seats','Priority support'], null, false, true),
  ('landlord_portfolio',    'landlord', 'Portfolio',    2000000, 20000000, 30, null, 'full',  true,  'Portfolio analytics and more team seats', 24,
    '{"properties":100,"seats":10}', array['Up to 100 properties','Portfolio analytics','Up to 10 team seats','Priority support'], null, false, true),
  ('landlord_enterprise',   'landlord', 'Enterprise',   0,       0,        30, null, 'full',  true,  'Large portfolios, migration and integrations', 25,
    '{}', array['Large portfolios','Data migration and integrations','Negotiated service levels'], null, true, true),

  -- Property managers (estate managers: RentCreeb Property Operations)
  ('manager_free',       'manager', 'Free',            0,       0,        30, null, 'basic', false, 'Try property operations with a few units', 30,
    '{"units":3,"seats":1}', array['Up to 3 units','Tenants, rent and maintenance','Owner records'], null, false, true),
  ('manager_starter',    'manager', 'Manager Starter', 500000,  5000000,  30, null, 'full',  false, 'For a growing management book', 31,
    '{"units":20,"seats":2,"extraUnitKobo":30000}', array['20 units included','Extra units ₦300 each / month','Owner statements and reports','2 team seats'], null, false, true),
  ('manager_growth',     'manager', 'Manager Growth',  1200000, 12000000, 30, null, 'full',  true,  'More units, automation and team workflows', 32,
    '{"units":75,"seats":5,"extraUnitKobo":25000}', array['75 units included','Extra units ₦250 each / month','Automation and team workflows','5 team seats','Priority support'], null, false, true),
  ('manager_pro',        'manager', 'Manager Pro',     2500000, 25000000, 30, null, 'full',  true,  'Large portfolios across many owners', 33,
    '{"units":250,"seats":10,"extraUnitKobo":20000}', array['250 units included','Extra units ₦200 each / month','Portfolio analytics','10 team seats','Priority support'], null, false, true),
  ('manager_enterprise', 'manager', 'Enterprise',      0,       0,        30, null, 'full',  true,  'Negotiated units, seats and integrations', 34,
    '{}', array['Negotiated units and seats','Integrations','Dedicated support'], null, true, true),

  -- Developers (Development Hub)
  ('developer_free',       'developer', 'Free',       0,       0,        30, null, 'basic', false, 'Create your developer profile and draft projects', 40,
    '{"projects":0,"seats":1}', array['Developer profile','Draft projects (publishing needs a plan)'], null, false, true),
  ('developer_starter',    'developer', 'Starter',    1000000, 10000000, 30, null, 'basic', false, 'One live project with buyer enquiries', 41,
    '{"projects":1,"seats":1}', array['1 published project','Buyer enquiries and lead inbox','Progress updates'], null, false, true),
  ('developer_growth',     'developer', 'Growth',     2500000, 25000000, 30, null, 'full',  false, 'Several projects with lead tools and analytics', 42,
    '{"projects":5,"seats":3}', array['5 published projects','Lead tools and site-visit scheduling','Project analytics','3 team seats'], null, false, true),
  ('developer_pro',        'developer', 'Pro',        5000000, 50000000, 30, null, 'full',  true,  'A full development portfolio', 43,
    '{"projects":20,"seats":10}', array['20 published projects','Advanced analytics','10 team seats','Priority support'], null, false, true),
  ('developer_enterprise', 'developer', 'Enterprise', 0,       0,        30, null, 'full',  true,  'Custom capacity, campaigns and integrations', 44,
    '{}', array['Custom project capacity','Campaigns and integrations'], null, true, true),

  -- Investors
  ('investor_free', 'investor', 'Free',         0,       0,        30, null, 'basic', false, 'Discover and save opportunities', 50,
    '{}', array['Opportunity discovery','Watchlist and interest requests','Yield calculator'], null, false, true),
  ('investor_pro',  'investor', 'Investor Pro', 1000000, 10000000, 30, null, 'full',  false, 'Advanced comparison, portfolio tools and downloadable analysis', 51,
    '{"pro":true}', array['Side-by-side comparison','Portfolio tracking','Downloadable analysis'], null, false, true),

  -- Shortlet hosts (any lister role; a separate subscription from the role plan)
  ('host_casual', 'host', 'Casual Host',         0,       0,        30, null, 'basic', false, 'List and take bookings; 12% booking commission', 60,
    '{}', array['Shortlet listings and calendar','Standard enquiries','12% booking commission'], 12, false, true),
  ('host_plus',   'host', 'Host Plus',           300000,  3000000,  30, null, 'full',  false, 'Analytics, pricing tools and guest workflow; 8% commission', 61,
    '{}', array['Host analytics and pricing tools','Guest workflow','8% booking commission'], 8, false, true),
  ('host_pro',    'host', 'Host Pro',            750000,  7500000,  30, null, 'full',  true,  'Automation and multiple listings; 5% commission', 62,
    '{}', array['Automation and guest management','Multiple listings','5% booking commission','Priority support'], 5, false, true),
  ('host_multi',  'host', 'Multi-property Host', 1500000, 15000000, 30, null, 'full',  true,  'Portfolio tools and team; negotiated 3–5% commission', 63,
    '{"seats":5}', array['Multi-property management','Team tools and portfolio reporting','Negotiated 3–5% commission (4% by default)'], 4, false, true),

  -- Artisans: free at launch; paid plans exist but stay off until job volume proves the value (the dashboard can switch them on).
  ('artisan_free',     'artisan', 'Free',     0,      0,       30, null, 'basic', false, 'Job alerts, quotes and payouts', 70,
    '{}', array['Job alerts and quotes','Guaranteed payment on completed jobs','Profile and reviews'], null, false, true),
  ('artisan_pro',      'artisan', 'Pro',      200000, 2000000, 30, null, 'full',  false, 'Repeat-client tools and better visibility', 71,
    '{}', array['Repeat-client tools','Business profile'], null, false, false),
  ('artisan_business', 'artisan', 'Business', 500000, 5000000, 30, null, 'full',  true,  'Team schedules, dispatch and reporting', 72,
    '{"seats":5}', array['Team schedules and dispatch','Reporting','5 team seats'], null, false, false)
on conflict (code) do nothing;
