-- 047: Paid promotions (Commercial & Ecosystem Master Plan §7, §8, §6, §12): listing boosts, featured / premium
-- listings, homepage spotlight, area top placement, developer project campaigns, featured artisan profiles and featured
-- shortlets. Sold separately from plans, so free and low-tier users can buy visibility. Every promoted placement is
-- shown with a "Sponsored" label.
--
-- promotion_products: what can be bought (admins edit prices in the dashboard).
-- promotions: what someone bought for one listing / project / artisan profile, with its dates.
-- promo_credit_ledger: boost credits (bought in packs, or included monthly in Agent Pro / Business).
-- Re-runnable.

create table if not exists promotion_products (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  -- listing = a property (rent, sale or shortlet); project = a developer project; artisan = an artisan's profile.
  target text not null check (target in ('listing', 'project', 'artisan')),
  -- boost: top of normal results for its days; featured / premium: highlighted + sponsored slots; spotlight: homepage;
  -- area_top: first in searches for one area; campaign: developer project placement (homepage when on_homepage);
  -- credits: a pack of boost credits (no placement by itself).
  kind text not null check (kind in ('boost', 'featured', 'premium', 'spotlight', 'area_top', 'campaign', 'credits')),
  name text not null, description text,
  price_kobo bigint not null check (price_kobo >= 0),
  duration_days int not null default 7 check (duration_days between 0 and 365),
  credits int not null default 0 check (credits >= 0),   -- credits packs: how many boosts
  on_homepage boolean not null default false,
  contact_sales boolean not null default false,          -- custom campaigns: "Talk to us"
  rank int not null default 0,                            -- higher shows first among sponsored items
  active boolean not null default true,
  sort_order int not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists promotions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references profiles(id) on delete cascade,
  product_id uuid not null references promotion_products(id),
  target text not null check (target in ('listing', 'project', 'artisan')),
  target_id uuid not null,
  area text,                                              -- area_top: the area it tops (e.g. "Lekki Phase 1")
  status text not null default 'pending' check (status in ('pending', 'active', 'expired', 'cancelled')),
  paid_with text not null default 'card' check (paid_with in ('card', 'credit', 'plan_credit', 'admin')),
  payment_id uuid references payments(id),
  starts_at timestamptz, ends_at timestamptz,
  price_kobo bigint not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists promotions_live_idx on promotions (target, status, ends_at);
create index if not exists promotions_target_idx on promotions (target_id, status);
create index if not exists promotions_user_idx on promotions (user_id, created_at desc);

create table if not exists promo_credit_ledger (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references profiles(id) on delete cascade,
  delta int not null,                                     -- + bought / granted, − used
  reason text not null,
  ref text unique,                                        -- payment / promotion reference: never applied twice
  created_at timestamptz not null default now()
);
create index if not exists promo_credit_ledger_user_idx on promo_credit_ledger (user_id, created_at desc);

-- Payments for promotions.
alter table payments add column if not exists promotion_id uuid references promotions(id) on delete set null;
alter table payments drop constraint if exists payments_purpose_check;
alter table payments add constraint payments_purpose_check
  check (purpose in ('inspection', 'subscription', 'rent', 'rentsave', 'job_escrow', 'job_topup', 'bill', 'utility', 'wallet_topup',
                     'nin_verification', 'shortlet', 'promotion'));

alter table promotion_products enable row level security; -- API only (service role)
alter table promotions enable row level security;
alter table promo_credit_ledger enable row level security;

-- Launch prices (Section 30 / §7 / §8). "do nothing" on conflict keeps prices admins change later.
insert into promotion_products (code, target, kind, name, description, price_kobo, duration_days, credits, on_homepage, contact_sales, rank, sort_order) values
  ('boost_1',            'listing', 'boost',     'Listing Boost',          'Top of normal results in its area for 3 days', 50000,   3,  0, false, false, 10, 1),
  ('boost_pack_3',       'listing', 'credits',   '3 Boosts',               'Three boosts to use any time',                 120000,  0,  3, false, false, 0,  2),
  ('boost_pack_10',      'listing', 'credits',   '10 Boosts',              'Ten boosts to use any time',                   350000,  0, 10, false, false, 0,  3),
  ('featured_7',         'listing', 'featured',  'Featured Listing',       'Highlighted and shown in sponsored slots for 7 days', 150000, 7, 0, false, false, 30, 4),
  ('premium_7',          'listing', 'premium',   'Premium Listing',        'Large highlighted card, top sponsored slot for 7 days', 350000, 7, 0, false, false, 50, 5),
  ('area_top_7',         'listing', 'area_top',  'Area Top Placement',     'First in searches for your area for 7 days',  300000,  7,  0, false, false, 40, 6),
  ('spotlight_7',        'listing', 'spotlight', 'Homepage Spotlight',     'On the homepage for 7 days',                   500000,  7,  0, true,  false, 60, 7),
  ('spotlight_30',       'listing', 'spotlight', 'Homepage Spotlight · 30 days', 'On the homepage for 30 days',            1200000, 30, 0, true,  false, 60, 8),
  ('dev_launch',         'project', 'campaign',  'Launch',                 'Featured project placement and campaign visibility', 1500000, 7, 0, false, false, 20, 20),
  ('dev_visibility',     'project', 'campaign',  'Visibility',             'Featured placement plus promotional boost',   3000000, 14, 0, false, false, 30, 21),
  ('dev_growth',         'project', 'campaign',  'Growth',                 'Project visibility, campaign tools and lead reporting', 6000000, 30, 0, false, false, 40, 22),
  ('dev_premium_estate', 'project', 'campaign',  'Premium Estate Campaign','Homepage placement and campaign promotion',   10000000, 30, 0, true,  false, 60, 23),
  ('dev_enterprise',     'project', 'campaign',  'Enterprise Campaign',    'Custom creative, media, audience and campaign package (from ₦150,000)', 15000000, 30, 0, true, true, 70, 24),
  ('artisan_featured_7', 'artisan', 'featured',  'Featured Profile · 7 days',  'Shown first to customers and in job quotes for 7 days', 200000, 7, 0, false, false, 30, 40),
  ('artisan_featured_30','artisan', 'featured',  'Featured Profile · 30 days', 'Shown first to customers and in job quotes for 30 days', 500000, 30, 0, false, false, 30, 41)
on conflict (code) do nothing;
