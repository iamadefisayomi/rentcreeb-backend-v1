-- 060: row level security on every table in the public schema. Idempotent: safe to run more than once.
-- Run in the Supabase SQL editor. Changes no data and drops no policy.
--
-- Why: 001 turned RLS on for every table that existed then, but later migrations created tables without it
-- (051 artisan marketplace, 052 Agent OS: 43 tables, among them agent_leads, commission_*, job_invoices and
-- *_credentials). The anon key is public (GET /api/v1/config hands it out for Realtime), so a table without RLS
-- can be read and written by anyone through Supabase's REST API, bypassing this backend entirely.
-- An audit on 2026-12-12 found the live tables that hold data already protected, but 36 empty ones could not be
-- confirmed by reading, and a database rebuilt from these migrations would not be protected at all.
--
-- Effect: the backend is unaffected (it uses the service-role key, which bypasses RLS). The apps only use Realtime on
-- calls, messages and notifications, which already have their own policies. Any table without a policy simply
-- becomes invisible to the anon and signed-in roles, which is the intended default ("denied unless allowed").
--
-- New tables: add `alter table <name> enable row level security;` in the migration that creates them, or re-run this.

do $$
declare t record;
begin
  for t in
    select c.relname as tablename
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relrowsecurity
  loop
    execute format('alter table public.%I enable row level security', t.tablename);
    raise notice 'RLS enabled on public.%', t.tablename;
  end loop;
end $$;

-- Check: this should return no rows.
select c.relname as table_without_rls
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relrowsecurity;
