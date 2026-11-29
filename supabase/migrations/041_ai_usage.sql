-- Per-user daily limits for AI features (e.g. "Use our AI to generate description": 3 a day).
-- One row per user, feature and day. ai_usage_take() checks and counts in one statement, so two quick requests
-- can't both slip past the limit; ai_usage_give_back() returns a use when the AI call failed.
create table if not exists ai_usage (
  user_id uuid not null references profiles(id) on delete cascade,
  feature text not null,
  day date not null,
  count int not null default 0 check (count >= 0),
  updated_at timestamptz not null default now(),
  primary key (user_id, feature, day)
);
alter table ai_usage enable row level security; -- API only

create or replace function ai_usage_take(p_user uuid, p_feature text, p_day date, p_limit int)
returns boolean language plpgsql security definer set search_path = public as $$
declare n int;
begin
  insert into ai_usage (user_id, feature, day, count) values (p_user, p_feature, p_day, 1)
  on conflict (user_id, feature, day) do update set count = ai_usage.count + 1, updated_at = now()
    where ai_usage.count < p_limit
  returning count into n;
  return n is not null;
end $$;

create or replace function ai_usage_give_back(p_user uuid, p_feature text, p_day date)
returns void language sql security definer set search_path = public as $$
  update ai_usage set count = greatest(count - 1, 0), updated_at = now() where user_id = p_user and feature = p_feature and day = p_day;
$$;

revoke all on function ai_usage_take(uuid, text, date, int) from public, anon, authenticated;
revoke all on function ai_usage_give_back(uuid, text, date) from public, anon, authenticated;
