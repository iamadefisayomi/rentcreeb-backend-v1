-- 061: Hiring. Job applications from rentcreeb.com/careers and everything from application to employment:
-- pipeline stages, messages with the applicant, internal notes, interviews, offers and onboarding.
-- Open roles themselves stay in app_settings ('careers'). Only the API (service role) touches these tables:
-- RLS is on with no policies. Applicants reach their own application through a secret link (token_hash).
-- Safe to re-run.

create table if not exists career_applications (
  id uuid primary key default gen_random_uuid(),
  role_id text,                                   -- id of the open role (app_settings 'careers'); null = general application
  role_title text not null default 'General application',
  name text not null,
  email text not null,
  phone text,
  location text,
  team text,
  profile_url text,
  cv_path text,                                   -- private Bunny path (career-files/…)
  cv_name text,
  cv_link text,                                   -- or a link to the CV (Drive, Dropbox…)
  cover_letter text,
  stage text not null default 'applied'
    check (stage in ('applied', 'screening', 'interview', 'assessment', 'references', 'offer', 'hired', 'rejected', 'withdrawn')),
  rating smallint check (rating between 1 and 5),
  tags text[] not null default '{}',
  token_hash text not null unique,                -- sha256 of the applicant's status-page token
  token_version int not null default 1,           -- the token is derived from (id, version); bump to cancel old links
  unread_admin int not null default 0,            -- applicant messages / responses not yet seen by an admin
  offer jsonb,                                    -- current offer: title, salary, startDate, status sent|accepted|declined|withdrawn…
  onboarding jsonb not null default '{}'::jsonb,  -- checklist: { items: { key: { done, at, by } }, startDate }
  source text not null default 'website',
  stage_changed_at timestamptz not null default now(),
  last_activity_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists career_applications_stage_idx on career_applications (stage, created_at desc);
create index if not exists career_applications_role_idx on career_applications (role_id);
create index if not exists career_applications_email_idx on career_applications (lower(email));
create index if not exists career_applications_activity_idx on career_applications (last_activity_at desc);

-- Timeline: messages both ways, internal notes, stage changes, interview / offer / onboarding events.
create table if not exists career_application_events (
  id uuid primary key default gen_random_uuid(),
  application_id uuid not null references career_applications(id) on delete cascade,
  kind text not null check (kind in ('applied', 'note', 'message', 'reply', 'stage', 'interview', 'offer', 'onboarding', 'system')),
  body text,
  meta jsonb not null default '{}'::jsonb,         -- e.g. { files: [{ path, name, size, mime }], from, to }
  admin_id uuid references profiles(id) on delete set null,
  visible_to_applicant boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists career_application_events_app_idx on career_application_events (application_id, created_at);

create table if not exists career_interviews (
  id uuid primary key default gen_random_uuid(),
  application_id uuid not null references career_applications(id) on delete cascade,
  title text not null default 'Interview',
  scheduled_at timestamptz not null,
  duration_min int not null default 30 check (duration_min between 10 and 480),
  mode text not null default 'video' check (mode in ('video', 'phone', 'in_person')),
  location text,                                  -- meeting link, phone number or address
  interviewers text,
  status text not null default 'scheduled' check (status in ('scheduled', 'completed', 'cancelled', 'no_show')),
  applicant_response text not null default 'pending' check (applicant_response in ('pending', 'confirmed', 'reschedule_requested')),
  applicant_note text,
  feedback text,                                  -- internal
  score smallint check (score between 1 and 5),   -- internal
  created_by uuid references profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists career_interviews_app_idx on career_interviews (application_id, scheduled_at);
create index if not exists career_interviews_upcoming_idx on career_interviews (scheduled_at) where status = 'scheduled';

-- Added after the first version of this file: safe on a database that already ran it.
alter table career_applications add column if not exists token_version int not null default 1;

alter table career_applications enable row level security;
alter table career_application_events enable row level security;
alter table career_interviews enable row level security;
