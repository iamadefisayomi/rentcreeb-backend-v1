-- 070: Zoho Meeting links for interviews. A full admin connects the company's Zoho account once in the admin console
-- (Integrations → Zoho Meeting); interviews scheduled as video calls then get a Zoho Meeting with a join link.
-- The refresh token is stored encrypted (AES-256-GCM, key derived from the server pepper). Safe to run more than once.
create table if not exists integration_accounts (
  provider text primary key check (provider in ('zoho_meeting')),
  account_email text,
  token_enc text not null,
  -- Zoho organisation id (zsoid) and the host's user id (zuid): needed in every meeting call.
  meta jsonb not null default '{}'::jsonb,
  connected_by uuid references profiles(id) on delete set null,
  connected_at timestamptz not null default now()
);
-- Read and written by the API only (service role).
alter table integration_accounts enable row level security;

alter table career_interviews add column if not exists meeting_key text;
alter table career_interviews add column if not exists meeting_link text;
-- The host's start link (opens the meeting as presenter): shown to staff only, never emailed.
alter table career_interviews add column if not exists meeting_start_link text;
