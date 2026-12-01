-- ════════════════════════════════════════════════════════════════════════════════════════════════════
-- RentCreeb Shortlet, Phase 1 (core marketplace).
-- A shortlet is a normal listing (properties: photos, address, approval, search) with listed_in = 'short-let',
-- price_period = 'night', plus its shortlet settings below. Bookings are their own domain with separate
-- booking / payment / check-in / refund / payout / deposit states. Overlapping stays are impossible: the database
-- refuses them (exclusion constraint), so two guests paying at the same moment can never get the same dates.
-- ════════════════════════════════════════════════════════════════════════════════════════════════════
create extension if not exists btree_gist;

-- Listings can be priced per night.
alter table properties drop constraint if exists properties_price_period_check;
alter table properties add constraint properties_price_period_check check (price_period in ('year', 'month', 'outright', 'night'));

-- ── Shortlet settings (one row per shortlet listing) ──
create table if not exists shortlet_settings (
  property_id uuid primary key references properties(id) on delete cascade,
  nightly_kobo bigint not null check (nightly_kobo > 0),
  weekend_kobo bigint check (weekend_kobo > 0),                      -- Friday and Saturday nights; null = nightly
  weekly_discount_pct int not null default 0 check (weekly_discount_pct between 0 and 80),    -- 7+ nights
  monthly_discount_pct int not null default 0 check (monthly_discount_pct between 0 and 80),  -- 28+ nights
  cleaning_fee_kobo bigint not null default 0 check (cleaning_fee_kobo >= 0),
  deposit_kobo bigint not null default 0 check (deposit_kobo >= 0),  -- refundable security deposit
  extra_guest_fee_kobo bigint not null default 0 check (extra_guest_fee_kobo >= 0), -- per guest per night above guests_included
  guests_included int not null default 2 check (guests_included >= 1),
  max_guests int not null default 2 check (max_guests >= 1),
  beds int not null default 1 check (beds >= 0),
  min_nights int not null default 1 check (min_nights >= 1),
  max_nights int not null default 90 check (max_nights >= 1),
  check_in_time text not null default '14:00' check (check_in_time ~ '^[0-2][0-9]:[0-5][0-9]$'),
  check_out_time text not null default '12:00' check (check_out_time ~ '^[0-2][0-9]:[0-5][0-9]$'),
  checkin_method text not null default 'meet_greet'
    check (checkin_method in ('meet_greet', 'key_handover', 'lockbox', 'smart_lock', 'reception', 'caretaker')),
  -- Private: shown only to the confirmed guest, from 24 hours before check-in. Never on the public listing.
  checkin_instructions text, wifi_details text, caretaker_phone text,
  house_rules text,
  amenities text[] not null default '{}',
  cancellation_policy text not null default 'moderate' check (cancellation_policy in ('flexible', 'moderate', 'strict', 'non_refundable')),
  booking_mode text not null default 'request' check (booking_mode in ('instant', 'request')),
  request_expiry_hours int not null default 24 check (request_expiry_hours between 1 and 72),
  advance_days int not null default 365 check (advance_days between 1 and 730),
  updated_at timestamptz not null default now(),
  check (max_guests >= guests_included), check (max_nights >= min_nights)
);

-- ── Availability calendar: overrides per day (no row = open at the listing's normal price) ──
create table if not exists shortlet_calendar (
  property_id uuid not null references properties(id) on delete cascade,
  day date not null,
  available boolean not null default true,
  price_kobo bigint check (price_kobo > 0),   -- a special price for this night
  note text,
  primary key (property_id, day)
);

-- ── Bookings ──
create table if not exists shortlet_bookings (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,                        -- short reference shown to guest and host (RCS-XXXXXX)
  property_id uuid not null references properties(id),
  guest_id uuid references profiles(id) on delete set null,
  host_id uuid references profiles(id) on delete set null,
  check_in date not null, check_out date not null check (check_out > check_in),
  nights int not null check (nights > 0), guests int not null check (guests > 0),
  status text not null check (status in ('pending_host', 'awaiting_payment', 'confirmed', 'completed', 'cancelled', 'declined', 'expired')),
  payment_status text not null default 'unpaid' check (payment_status in ('unpaid', 'pending', 'paid', 'partially_refunded', 'refunded')),
  checkin_status text not null default 'not_checked_in' check (checkin_status in ('not_checked_in', 'checked_in', 'checked_out')),
  refund_status text not null default 'none' check (refund_status in ('none', 'pending', 'processed', 'failed')),
  payout_status text not null default 'awaiting_settlement'
    check (payout_status in ('awaiting_settlement', 'scheduled', 'processing', 'paid', 'failed', 'on_hold', 'reversed', 'none')),
  deposit_status text not null default 'none' check (deposit_status in ('none', 'held', 'refunded', 'claimed')),
  -- Fixed at booking time: later price or policy changes never alter an existing booking.
  pricing jsonb not null, policy jsonb not null,
  accommodation_kobo bigint not null, extra_guest_kobo bigint not null default 0, cleaning_kobo bigint not null default 0,
  service_fee_kobo bigint not null default 0, deposit_kobo bigint not null default 0, total_kobo bigint not null,
  commission_kobo bigint not null default 0, host_payout_kobo bigint not null default 0,
  hold_expires_at timestamptz, request_expires_at timestamptz,
  payment_id uuid references payments(id), escrow_id uuid references escrows(id), conversation_id uuid,
  guest_note text,
  cancelled_by text check (cancelled_by in ('guest', 'host', 'system', 'admin')), cancel_reason text, cancelled_at timestamptz,
  refund_kobo bigint not null default 0,
  confirmed_at timestamptz, checked_in_at timestamptz, checked_out_at timestamptz, payout_released_at timestamptz,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  -- THE inventory rule: two live bookings of one listing can never share a night.
  constraint shortlet_no_overlap exclude using gist (property_id with =, daterange(check_in, check_out, '[)') with &&)
    where (status in ('pending_host', 'awaiting_payment', 'confirmed', 'completed'))
);
create index if not exists shortlet_bookings_guest_idx on shortlet_bookings (guest_id, created_at desc);
create index if not exists shortlet_bookings_host_idx on shortlet_bookings (host_id, status, check_in);
create index if not exists shortlet_bookings_sweep_idx on shortlet_bookings (status, hold_expires_at, request_expires_at);

-- ── Reviews (only completed stays) ──
create table if not exists shortlet_reviews (
  booking_id uuid primary key references shortlet_bookings(id) on delete cascade,
  property_id uuid not null references properties(id) on delete cascade,
  guest_id uuid references profiles(id) on delete set null, host_id uuid references profiles(id) on delete set null,
  rating int not null check (rating between 1 and 5),
  cleanliness int check (cleanliness between 1 and 5), accuracy int check (accuracy between 1 and 5),
  communication int check (communication between 1 and 5), location int check (location between 1 and 5),
  value int check (value between 1 and 5), checkin int check (checkin between 1 and 5),
  comment text check (char_length(comment) <= 2000), host_reply text check (char_length(host_reply) <= 1000),
  hidden boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists shortlet_reviews_property_idx on shortlet_reviews (property_id, created_at desc);

-- ── Payments, escrow and chat know about shortlet bookings ──
alter table payments add column if not exists shortlet_booking_id uuid references shortlet_bookings(id) on delete set null;
alter table payments drop constraint if exists payments_purpose_check;
alter table payments add constraint payments_purpose_check
  check (purpose in ('inspection', 'subscription', 'rent', 'rentsave', 'job_escrow', 'job_topup', 'bill', 'utility', 'wallet_topup', 'nin_verification', 'shortlet'));
alter table escrows add column if not exists shortlet_booking_id uuid references shortlet_bookings(id) on delete set null;
alter table escrows drop constraint if exists escrows_kind_check;
alter table escrows add constraint escrows_kind_check check (kind in ('inspection', 'job', 'shortlet'));
alter table conversations drop constraint if exists conversations_context_type_check;
alter table conversations add constraint conversations_context_type_check
  check (context_type in ('booking', 'job', 'support', 'roommate', 'property', 'project', 'shortlet'));

alter table shortlet_settings enable row level security;  -- API only (service role)
alter table shortlet_calendar enable row level security;
alter table shortlet_bookings enable row level security;
alter table shortlet_reviews enable row level security;
