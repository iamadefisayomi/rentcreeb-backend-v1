/**
 * Backup + restore drill on a throwaway local Postgres. Never touches the live database.
 *
 *   node scripts/db-restore-drill.mjs                    # rebuild from migrations, synthetic data, dump, restore, compare
 *   node scripts/db-restore-drill.mjs --dump file.dump   # restore a real pg_dump (-Fc) of production and check it
 *
 * Needs the PostgreSQL 17 client/server binaries (PG_BIN, default "C:/Program Files/PostgreSQL/17/bin" or PATH).
 * What it proves:
 *   1. the database can be rebuilt from backend/supabase/migrations alone (disaster recovery of the schema);
 *   2. a pg_dump of it restores into an empty database with every table, row, function, policy, index and trigger;
 *   3. how long each step takes (an RTO estimate at this size).
 * Supabase-only pieces the migrations rely on (auth.users, auth.uid(), realtime.messages, the realtime publication,
 * the anon/authenticated/service_role roles) are stood up with minimal stand-ins first.
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const BIN = process.env.PG_BIN || (existsSync('C:/Program Files/PostgreSQL/17/bin') ? 'C:/Program Files/PostgreSQL/17/bin' : '');
const exe = (n) => (BIN ? join(BIN, process.platform === 'win32' ? `${n}.exe` : n) : n);
const PORT = Number(process.env.DRILL_PORT || 54329);
const dumpArg = process.argv.indexOf('--dump');
const REAL_DUMP = dumpArg > 0 ? resolve(process.argv[dumpArg + 1]) : null;
const MIGRATIONS = resolve('supabase/migrations');

const work = mkdtempSync(join(tmpdir(), 'rc-drill-'));
const data = join(work, 'pgdata');
const timings = {};
const time = async (label, fn) => { const t = Date.now(); const r = await fn(); timings[label] = Date.now() - t; return r; };
const run = (cmd, args, opts = {}) => execFileSync(exe(cmd), args, { stdio: ['pipe', 'pipe', 'pipe'], encoding: 'utf8', ...opts });
const psql = (db, sql, extra = []) => run('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', String(PORT), '-U', 'postgres', '-d', db, '-At', ...extra, '-c', sql]);
const psqlFile = (db, file) => run('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', String(PORT), '-U', 'postgres', '-d', db, '-f', file]);

const SHIM = `
do $$ begin
  if not exists (select from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
end $$;
create schema if not exists auth;
create table if not exists auth.users (id uuid primary key default gen_random_uuid(), email text, phone text, raw_user_meta_data jsonb default '{}'::jsonb,
  email_confirmed_at timestamptz, created_at timestamptz default now(), updated_at timestamptz default now());
create or replace function auth.uid() returns uuid language sql stable as $f$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $f$;
create or replace function auth.role() returns text language sql stable as $f$ select nullif(current_setting('request.jwt.claim.role', true), '') $f$;
create or replace function auth.jwt() returns jsonb language sql stable as $f$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $f$;
create schema if not exists realtime;
create table if not exists realtime.messages (id bigserial primary key, topic text, extension text, payload jsonb, event text, private boolean default false, inserted_at timestamptz default now());
alter table realtime.messages enable row level security;
create or replace function realtime.topic() returns text language sql stable as $f$ select nullif(current_setting('realtime.topic', true), '') $f$;
do $$ begin if not exists (select from pg_publication where pubname = 'supabase_realtime') then create publication supabase_realtime; end if; end $$;
create schema if not exists extensions;
`;

// Synthetic, clearly fake data across the money and people tables (never production data).
const SEED = `
insert into auth.users (id, email) select ('00000000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, 'drill' || g || '@example.invalid' from generate_series(1, 200) g;
do $$ declare c text; cols text; begin
  -- profiles: fill only columns that are NOT NULL without a default, with neutral values.
  select string_agg(quote_ident(column_name), ',') into cols from information_schema.columns
   where table_schema = 'public' and table_name = 'profiles' and is_nullable = 'NO' and column_default is null and column_name <> 'id';
  execute format('insert into profiles (id%s) select id%s from auth.users on conflict do nothing',
    coalesce(',' || cols, ''), coalesce((select string_agg(case when data_type in ('text','character varying') then ',''drill''' when data_type = 'boolean' then ',false' when data_type like 'timestamp%' then ',now()' when data_type in ('integer','bigint','numeric','smallint') then ',0' when data_type = 'jsonb' then ',''{}''::jsonb' when data_type = 'ARRAY' then ',''{}''' when data_type = 'uuid' then ',gen_random_uuid()' else ',null' end, '' order by ordinal_position)
      from information_schema.columns where table_schema = 'public' and table_name = 'profiles' and is_nullable = 'NO' and column_default is null and column_name <> 'id'), ''));
end $$;
insert into wallets (user_id) select id from profiles on conflict do nothing;
select wallet_credit(user_id, 100000 + (row_number() over ())::bigint * 7, 'drill', 'Drill credit', 'drill:' || user_id) from wallets;
`;

const FINGERPRINT = `
select json_build_object(
  'tables', (select count(*) from pg_tables where schemaname = 'public'),
  'functions', (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'),
  'policies', (select count(*) from pg_policies where schemaname in ('public', 'realtime')),
  'indexes', (select count(*) from pg_indexes where schemaname = 'public'),
  'triggers', (select count(*) from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and not t.tgisinternal),
  'constraints', (select count(*) from pg_constraint c join pg_namespace n on n.oid = c.connamespace where n.nspname = 'public'),
  'rls_off', (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity),
  'rows', (select coalesce(sum(n_live_tup), 0) from pg_stat_user_tables)
)`;
/** Per-table content checksum: order-independent md5 over every row's text form. */
const CHECKSUMS = `
do $$ declare t record; h text; begin
  create temp table if not exists _sums (tbl text primary key, n bigint, md5 text);
  for t in select tablename from pg_tables where schemaname = 'public' order by 1 loop
    execute format('select md5(coalesce(string_agg(md5(x::text), '''' order by md5(x::text)), '''')) from public.%I x', t.tablename) into h;
    execute format('insert into _sums select %L, (select count(*) from public.%I), %L', t.tablename, t.tablename, h);
  end loop;
end $$;
select json_object_agg(tbl, json_build_array(n, md5)) from _sums;`;

let pg;
async function main() {
  if (!existsSync(exe('initdb')) && BIN) throw new Error(`PostgreSQL binaries not found in ${BIN} (set PG_BIN)`);
  await time('initdb', () => run('initdb', ['-D', data, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--no-locale']));
  pg = spawn(exe('postgres'), ['-D', data, '-p', String(PORT), '-c', 'listen_addresses=127.0.0.1', '-c', 'fsync=off'], { stdio: 'ignore' });
  for (let i = 0; i < 60; i++) { try { psql('postgres', 'select 1'); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }

  const report = { mode: REAL_DUMP ? 'restore real dump' : 'rebuild + synthetic', migrations: 0 };
  let source = 'drill_source';
  if (!REAL_DUMP) {
    psql('postgres', `create database ${source}`);
    writeFileSync(join(work, 'shim.sql'), SHIM);
    psqlFile(source, join(work, 'shim.sql'));
    const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
    await time('apply migrations', async () => {
      for (const f of files) {
        try { psqlFile(source, join(MIGRATIONS, f)); report.migrations++; }
        catch (e) { throw new Error(`migration ${f} failed: ${String(e.stderr || e.message).split('\n').filter(Boolean).slice(-3).join(' | ')}`); }
      }
    });
    writeFileSync(join(work, 'seed.sql'), SEED);
    await time('synthetic data', () => psqlFile(source, join(work, 'seed.sql')));
    psql(source, 'analyze');
  }

  const dump = REAL_DUMP ?? join(work, 'backup.dump');
  if (!REAL_DUMP) await time('pg_dump', () => run('pg_dump', ['-h', '127.0.0.1', '-p', String(PORT), '-U', 'postgres', '-Fc', '-Z', '6', '-f', dump, source]));
  report.dumpBytes = statSync(dump).size;

  psql('postgres', 'create database drill_restored');
  // Our own dump already carries the auth/realtime stand-ins; a real Supabase dump needs them (and the roles) first.
  if (REAL_DUMP) { writeFileSync(join(work, 'shim.sql'), SHIM); psqlFile('drill_restored', join(work, 'shim.sql')); }
  // Real Supabase dumps also contain auth/storage/realtime objects owned by roles that don't exist here: skip
  // ownership and privileges, and let pg_restore report (not abort on) objects the stand-ins already created.
  let restoreWarnings = '';
  await time('pg_restore', () => {
    try { run('pg_restore', ['-h', '127.0.0.1', '-p', String(PORT), '-U', 'postgres', '-d', 'drill_restored', '--no-owner', '--no-privileges', ...(REAL_DUMP ? [] : ['--exit-on-error']), dump]); }
    catch (e) { if (!REAL_DUMP) throw e; restoreWarnings = String(e.stderr || '').split('\n').filter((l) => /error/i.test(l)).slice(0, 10).join('\n'); }
  });
  psql('drill_restored', 'analyze');

  const restored = JSON.parse(psql('drill_restored', FINGERPRINT));
  report.restored = restored;
  if (!REAL_DUMP) {
    const original = JSON.parse(psql(source, FINGERPRINT));
    report.original = original;
    const a = JSON.parse(psql(source, CHECKSUMS).trim().split('\n').pop());
    const b = JSON.parse(psql('drill_restored', CHECKSUMS).trim().split('\n').pop());
    const differ = Object.keys({ ...a, ...b }).filter((t) => JSON.stringify(a[t]) !== JSON.stringify(b[t]));
    report.tablesCompared = Object.keys(a).length;
    report.tablesWithRows = Object.values(a).filter(([n]) => n > 0).length;
    report.contentMismatches = differ;
    report.structureMatches = ['tables', 'functions', 'policies', 'indexes', 'triggers', 'constraints', 'rls_off'].every((k) => original[k] === restored[k]);
    // The money invariant must survive: every wallet balance equals the sum of its ledger.
    report.walletLedgerMismatches = Number(psql('drill_restored', `select count(*) from wallets w where w.available_kobo <> coalesce((select sum(case when direction = 'credit' then amount_kobo else -amount_kobo end) from wallet_transactions t where t.user_id = w.user_id), 0)`));
  } else report.restoreErrors = restoreWarnings || 'none';
  report.timingsMs = timings;
  report.ok = REAL_DUMP ? !restoreWarnings : report.structureMatches && report.contentMismatches.length === 0 && report.walletLedgerMismatches === 0;
  console.log(JSON.stringify(report, null, 2));
  return report.ok;
}

main().then((ok) => finish(ok ? 0 : 1)).catch((e) => { console.error('DRILL FAILED:', e.message); finish(1); });
function finish(code) {
  try { if (pg) { run('pg_ctl', ['-D', data, 'stop', '-m', 'fast']); } } catch { pg?.kill(); }
  setTimeout(() => { try { rmSync(work, { recursive: true, force: true }); } catch { /* Windows may still hold files briefly */ } process.exit(code); }, 1500);
}
