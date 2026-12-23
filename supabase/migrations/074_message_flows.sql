-- 074: Custom automatic messages and flows (console → Messages & alerts → Flows). Safe to run more than once.
-- A flow = trigger (an app event, a daily audience check, a date, or manual) + audience conditions + steps
-- (send / wait / condition / staff email / end). Each person going through a flow is a run.

-- When someone last used the app or website (signed-in request, at most one write per person per hour).
-- Powers "inactive for N days" audiences.
alter table profiles add column if not exists last_active_at timestamptz;
create index if not exists profiles_last_active_idx on profiles (last_active_at);

create table if not exists message_flows (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 1 and 120),
  description text check (description is null or length(description) <= 500),
  status text not null default 'draft' check (status in ('draft', 'active', 'paused', 'archived')),
  trigger jsonb not null default '{}'::jsonb,
  audience jsonb not null default '{}'::jsonb,
  steps jsonb not null default '[]'::jsonb,
  options jsonb not null default '{}'::jsonb,
  created_by uuid references profiles(id) on delete set null,
  updated_by uuid references profiles(id) on delete set null,
  activated_at timestamptz,
  last_enrolled_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists message_flows_status_idx on message_flows (status);
alter table message_flows enable row level security;

create table if not exists message_flow_runs (
  id uuid primary key default gen_random_uuid(),
  flow_id uuid not null references message_flows(id) on delete cascade,
  user_id uuid not null references profiles(id) on delete cascade,
  -- The step this person is on, by the step's own id (so editing or reordering steps never mis-sends).
  step_id text,
  status text not null default 'active' check (status in ('active', 'done', 'exited', 'failed', 'cancelled')),
  next_at timestamptz not null default now(),
  context jsonb not null default '{}'::jsonb,
  exit_reason text,
  started_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  finished_at timestamptz
);
-- One active run per person per flow.
create unique index if not exists message_flow_runs_one_active on message_flow_runs (flow_id, user_id) where status = 'active';
create index if not exists message_flow_runs_due_idx on message_flow_runs (next_at) where status = 'active';
create index if not exists message_flow_runs_flow_idx on message_flow_runs (flow_id, started_at desc);
create index if not exists message_flow_runs_user_idx on message_flow_runs (user_id, flow_id);
alter table message_flow_runs enable row level security;

-- Step-by-step history (kept 90 days with the delivery log).
create table if not exists message_flow_events (
  id bigint generated always as identity primary key,
  flow_id uuid not null references message_flows(id) on delete cascade,
  run_id uuid references message_flow_runs(id) on delete cascade,
  user_id uuid,
  step_id text,
  action text not null,
  status text not null,
  detail text,
  created_at timestamptz not null default now()
);
create index if not exists message_flow_events_flow_idx on message_flow_events (flow_id, created_at desc);
create index if not exists message_flow_events_run_idx on message_flow_events (run_id, id);
alter table message_flow_events enable row level security;
