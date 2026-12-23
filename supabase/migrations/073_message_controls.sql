-- 073: Admin control of every automatic message (console → Automatic messages). Safe to run more than once.
-- message_settings: one row per message the admin changed (no row = the built-in default). key examples:
--   alert.<type>  in-app alerts and their push / email / SMS / WhatsApp copies
--   email.<name>  emails sent directly (sign-up, password reset, invites, support, careers…)
--   ops.<rule>    staff alerts to the alert inbox (payment mismatch, server errors…)
--   _global       pauses and the staff alert recipients
create table if not exists message_settings (
  key text primary key check (key ~ '^(alert|email|ops)\.[a-z0-9_]+$' or key = '_global'),
  enabled boolean not null default true,
  channels jsonb not null default '{}'::jsonb,
  subject text check (subject is null or length(subject) <= 200),
  body text check (body is null or length(body) <= 2000),
  meta jsonb not null default '{}'::jsonb,
  updated_by uuid references profiles(id) on delete set null,
  updated_at timestamptz not null default now()
);
alter table message_settings enable row level security;

-- What actually went out (email, SMS, WhatsApp), and what was held back and why. Kept 90 days.
create table if not exists message_log (
  id bigint generated always as identity primary key,
  key text not null,
  channel text not null check (channel in ('email', 'sms', 'whatsapp')),
  recipient text,
  subject text,
  status text not null check (status in ('sent', 'failed', 'skipped')),
  reason text,
  created_at timestamptz not null default now()
);
create index if not exists message_log_created_idx on message_log (created_at desc);
create index if not exists message_log_key_idx on message_log (key, created_at desc);
alter table message_log enable row level security;
