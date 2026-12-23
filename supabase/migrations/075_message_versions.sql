-- 075: History for automatic messages and flows (console → Messages & alerts): every change keeps the state it
-- replaced, so any change can be undone. Safe to run more than once.
create table if not exists message_versions (
  id bigint generated always as identity primary key,
  -- setting:<key> (a built-in message) or flow:<uuid>
  target text not null check (target ~ '^(setting|flow):'),
  action text not null,
  -- The state before the change (null = built-in default / did not exist).
  snapshot jsonb,
  created_by uuid references profiles(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists message_versions_target_idx on message_versions (target, id desc);
alter table message_versions enable row level security;
