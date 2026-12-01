-- 049: One account, several roles + team seats (Commercial & Ecosystem Master Plan §2).
--
-- Roles: profiles.role stays the ACTIVE role (every permission check keeps working unchanged); profiles.roles lists every
-- role the account holds. Switching role changes the dashboard, permissions and workflows; data belongs to the person, so
-- nothing is duplicated (one identity, one wallet, one verification).
--
-- Teams: an owner (agent, landlord, estate manager, developer, host) invites people to work on their listings and
-- operations. Seats come from the owner's plan (limits.seats; owner included). Members get named permissions; every
-- action is still recorded under the member's own account. Re-runnable.

alter table profiles add column if not exists roles text[] not null default '{}';
update profiles set roles = array[role] where (roles is null or cardinality(roles) = 0) and role is not null;

create table if not exists teams (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null unique references profiles(id) on delete cascade,
  name text not null,
  created_at timestamptz not null default now()
);

create table if not exists team_members (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references teams(id) on delete cascade,
  user_id uuid references profiles(id) on delete cascade,      -- null until someone with the invited contact signs up / accepts
  invite_email text, invite_phone text,
  -- listings: add / edit / pause the owner's listings; bookings: inspections and shortlet requests; tenancies: tenants,
  -- rent and maintenance; finance: see revenue and payouts (never withdraw).
  permissions text[] not null default '{listings}',
  status text not null default 'invited' check (status in ('invited', 'active', 'declined', 'removed')),
  invited_by uuid references profiles(id),
  created_at timestamptz not null default now(), joined_at timestamptz,
  check (user_id is not null or invite_email is not null or invite_phone is not null),
  check (permissions <@ array['listings', 'bookings', 'tenancies', 'finance']::text[])
);
create unique index if not exists team_members_user_key on team_members (team_id, user_id) where user_id is not null and status in ('invited', 'active');
create index if not exists team_members_user_idx on team_members (user_id, status);
create index if not exists team_members_contact_idx on team_members (lower(invite_email), invite_phone) where status = 'invited';

alter table teams enable row level security;        -- API only (service role)
alter table team_members enable row level security;
