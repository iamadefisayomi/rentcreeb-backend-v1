-- 063: careers applications belong to a RentCreeb account (applicants sign in with Google before applying), so they
-- can follow every application from their account. Older applications (before sign-in was required) keep user_id null.
-- Safe to run more than once. Needs 061.
alter table career_applications add column if not exists user_id uuid references profiles(id) on delete set null;
create index if not exists career_applications_user_idx on career_applications (user_id, created_at desc) where user_id is not null;
