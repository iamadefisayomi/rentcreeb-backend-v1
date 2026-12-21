-- 068: deleted accounts. (1) Their email, phone number and NIN can't open a new account for 3 months.
-- (2) A forensic record of each deleted account is kept for full admins (bottom of this file).
-- The block table holds only one-way fingerprints (sha256 with the server pepper), and each row is purged once its
-- block ends (services/closedIdentities.ts). Safe to run more than once.

create table if not exists closed_identities (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('email', 'phone', 'nin')),
  value_hash text not null,
  closed_user_id uuid references profiles(id) on delete set null,
  blocked_until timestamptz not null,
  -- Set when staff lift the block early.
  lifted_at timestamptz,
  lifted_by uuid references profiles(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists closed_identities_lookup_idx on closed_identities (kind, value_hash, blocked_until);
create index if not exists closed_identities_user_idx on closed_identities (closed_user_id);

-- Read and written by the API only (service role).
alter table closed_identities enable row level security;

-- A deleted account keeps its locked sign-in record (payments and history point at it), but its Google / Apple
-- logins still hold the real email, and Supabase then refuses that email for any new account forever. Deleting
-- account removes those logins; the email/password login already carries a placeholder address.
create or replace function release_closed_account_logins(uid uuid) returns integer
language plpgsql security definer set search_path = auth, public as $$
declare n integer;
begin
  if not exists (select 1 from public.profiles where id = uid and deleted_at is not null) then
    raise exception 'account % is not deleted', uid;
  end if;
  delete from auth.identities where user_id = uid and provider <> 'email';
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function release_closed_account_logins(uuid) from public, anon, authenticated;
grant execute on function release_closed_account_logins(uuid) to service_role;

-- Forensic record of every deleted account (services/deletedRecords.ts): a full copy of the person's data taken
-- before the account is closed or permanently deleted. user_id has no foreign key on purpose, so the record
-- survives a permanent delete. Full admins only, through the API; each view is audited.
create table if not exists deleted_account_records (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  kind text not null check (kind in ('closed', 'deleted')),
  deleted_by text not null check (deleted_by in ('user', 'admin')),
  by_admin uuid,
  reason text,
  name text,
  email text,
  phone text,
  role text,
  ip text,
  user_agent text,
  snapshot jsonb not null,
  file_paths text[] not null default '{}',
  created_at timestamptz not null default now()
);
create index if not exists deleted_account_records_user_idx on deleted_account_records (user_id, created_at desc);
create index if not exists deleted_account_records_created_idx on deleted_account_records (created_at desc);
alter table deleted_account_records enable row level security;
