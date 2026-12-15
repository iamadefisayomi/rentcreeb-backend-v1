-- 062: NIN verification through ninja.ng Hosted KYC.
-- A check now starts as 'pending' (the person is on Ninja's page) and becomes success / failed / manual_review when
-- Ninja reports the outcome (webhook, or a status poll). Safe to run more than once.
alter table verifications drop constraint if exists verifications_status_check;
alter table verifications add constraint verifications_status_check
  check (status in ('success', 'failed', 'manual_review', 'pending'));

-- Pending checks are looked up by user (resume an open link) and swept when their link expires.
create index if not exists verifications_pending_idx on verifications (user_id, created_at desc) where status = 'pending';
