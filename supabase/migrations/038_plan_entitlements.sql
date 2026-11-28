-- Agent plan privileges as data, so what each plan includes is configured in one place (admin → Plans) and enforced
-- by the API, instead of being hard-coded text in the apps.
--   listing_limit      (existing) max listings pending review or live; null = unlimited
--   analytics          'basic' = overview, last 3 months · 'full' = every report, up to 24 months
--   priority_support   support requests jump the queue
--   featured_note      optional marketing line shown under the price
alter table subscription_plans
  add column if not exists analytics text not null default 'basic' check (analytics in ('basic', 'full')),
  add column if not exists priority_support boolean not null default false,
  add column if not exists description text,
  add column if not exists sort_order int not null default 0;

update subscription_plans set analytics = 'basic', priority_support = false, sort_order = 1, description = coalesce(description, 'Get started listing') where name = 'Starter';
update subscription_plans set analytics = 'full',  priority_support = true,  sort_order = 2, description = coalesce(description, 'Best for growing agents') where name = 'Pro';
update subscription_plans set analytics = 'full',  priority_support = true,  sort_order = 3, description = coalesce(description, 'For top-performing agents') where name = 'Elite';

-- Renewals and plan changes: what the new subscription took over from the previous one.
alter table subscriptions
  add column if not exists replaces_subscription_id uuid references subscriptions(id),
  add column if not exists carried_days int not null default 0;

-- Priority support: tickets from plans with priority_support are flagged and listed first for staff.
alter table support_tickets add column if not exists priority text not null default 'normal' check (priority in ('normal', 'high'));
create index if not exists support_tickets_priority_idx on support_tickets(priority, last_message_at desc);
