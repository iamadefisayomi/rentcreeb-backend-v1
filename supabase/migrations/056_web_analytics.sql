-- 056 Website analytics (first-party). The website sends page views, page-leave timings, custom events, Web Vitals and
-- JS errors through its own /api/a route to the backend, which drops bots, cleans paths (no tokens, no query strings
-- except search terms and UTM tags), classifies the channel and stores events here. No IP addresses are stored.
-- Reports are computed by web_report() for the admin dashboard. Raw events are purged after 400 days. Re-runnable.

create table if not exists web_events (
  id bigint generated always as identity primary key,
  ts timestamptz not null default now(),
  type text not null check (type in ('pageview', 'event', 'leave', 'vital', 'error')),
  visitor_id uuid not null,                 -- random id kept in the visitor's browser (no personal data)
  session_id uuid not null,                 -- ends after 30 minutes of inactivity
  user_id uuid references profiles(id) on delete set null,   -- set when the visitor is signed in
  role text,                                -- active role when signed in
  path text not null check (char_length(path) <= 300),
  title text check (char_length(title) <= 200),
  referrer_host text, channel text,         -- channel of the session's landing (Direct, Organic search, Social, Email, Paid, Referral)
  utm_source text, utm_medium text, utm_campaign text, utm_term text, utm_content text,
  device text, browser text, os text, screen_w int, lang text, tz text,
  country text, region text, city text,
  is_new_visitor boolean not null default false,
  is_entry boolean not null default false,  -- first page of the session
  name text check (char_length(name) <= 120),   -- event / vital name or error message
  value double precision,                   -- vital value, event value
  props jsonb,                              -- event properties; search terms on listing pages
  duration_ms int,                          -- visible time on the page (leave events)
  scroll_pct smallint                       -- deepest scroll on the page (leave events)
);
create index if not exists web_events_ts_idx on web_events (ts);
create index if not exists web_events_session_idx on web_events (session_id, ts);
create index if not exists web_events_visitor_idx on web_events (visitor_id, ts);
create index if not exists web_events_path_idx on web_events (path, ts) where type = 'pageview';
create index if not exists web_events_name_idx on web_events (type, name, ts);
create index if not exists web_events_user_idx on web_events (user_id, ts) where user_id is not null;
alter table web_events enable row level security;

/** Events in a window with the admin's filters applied. Path filter: exact, or a prefix ending in *. */
create or replace function web_ev(p_from timestamptz, p_to timestamptz, p_f jsonb)
returns setof web_events language sql stable as $$
  select * from web_events e
  where e.ts >= p_from and e.ts < p_to
    and (p_f->>'path' is null or e.path = p_f->>'path'
         or (right(p_f->>'path', 1) = '*' and e.path like left(p_f->>'path', length(p_f->>'path') - 1) || '%'))
    and (p_f->>'device' is null or e.device = p_f->>'device')
    and (p_f->>'browser' is null or e.browser = p_f->>'browser')
    and (p_f->>'os' is null or e.os = p_f->>'os')
    and (p_f->>'country' is null or e.country = p_f->>'country')
    and (p_f->>'region' is null or e.region = p_f->>'region')
    and (p_f->>'city' is null or e.city = p_f->>'city')
    and (p_f->>'channel' is null or e.channel = p_f->>'channel')
    and (p_f->>'source' is null or coalesce(e.utm_source, e.referrer_host, '(direct)') = p_f->>'source')
    and (p_f->>'campaign' is null or e.utm_campaign = p_f->>'campaign')
    and (p_f->>'role' is null or coalesce(e.role, 'guest') = p_f->>'role')
    and (p_f->>'lang' is null or e.lang = p_f->>'lang')
$$;

/** Top-N breakdown of events by a key expression (helper for web_report). */
create or replace function web_top(p_from timestamptz, p_to timestamptz, p_f jsonb, p_key text, p_limit int default 50)
returns jsonb language plpgsql stable as $$
declare r jsonb;
begin
  if p_key !~ '^[a-z_]+$' then raise exception 'bad key'; end if;
  execute format($q$
    select coalesce(jsonb_agg(jsonb_build_object('key', k, 'visitors', v, 'sessions', s, 'pageviews', p) order by v desc, p desc), '[]'::jsonb)
    from (select coalesce(%I::text, 'unknown') k, count(distinct visitor_id) v, count(distinct session_id) s, count(*) filter (where type = 'pageview') p
          from web_ev($1, $2, $3) group by 1 order by 2 desc, 4 desc limit $4) x $q$, p_key)
  into r using p_from, p_to, p_f, p_limit;
  return r;
end $$;

create or replace function web_report(p_kind text, p_from timestamptz, p_to timestamptz, p_f jsonb default '{}'::jsonb)
returns jsonb language plpgsql as $$
declare
  r jsonb;
  v_bucket text := case when p_f->>'bucket' = 'hour' then 'hour' else 'day' end;
  v_fmt text := case when p_f->>'bucket' = 'hour' then 'YYYY-MM-DD"T"HH24' else 'YYYY-MM-DD' end;
  v_steps jsonb;
  v_step jsonb;
  v_i int := 0;
  v_out jsonb := '[]'::jsonb;
  v_n bigint;
begin
  p_f := coalesce(p_f, '{}'::jsonb);

  if p_kind = 'overview' then
    with e as (select * from web_ev(p_from, p_to, p_f)),
    s as (select session_id, min(ts) st, max(ts) en, count(*) filter (where type = 'pageview') pvs, bool_or(type = 'event') ev from e group by session_id),
    b as (select date_trunc(v_bucket, ts at time zone 'Africa/Lagos') t, count(*) filter (where type = 'pageview') pv,
                 count(distinct visitor_id) vi, count(distinct session_id) se from e group by 1)
    select jsonb_build_object(
      'pageviews', (select count(*) from e where type = 'pageview'),
      'visitors', (select count(distinct visitor_id) from e),
      'newVisitors', (select count(distinct visitor_id) from e where is_new_visitor),
      'sessions', (select count(*) from s),
      'bounceRate', (select round(100.0 * count(*) filter (where pvs <= 1 and not ev and en - st < interval '10 seconds') / nullif(count(*), 0), 1) from s),
      'avgSessionSec', (select coalesce(round(avg(extract(epoch from en - st))::numeric, 0), 0) from s),
      'pagesPerSession', (select coalesce(round(avg(pvs)::numeric, 2), 0) from s where pvs > 0),
      'signedInVisitors', (select count(distinct visitor_id) from e where user_id is not null),
      'events', (select count(*) from e where type = 'event'),
      'avgTimeOnPageSec', (select coalesce(round(avg(duration_ms)::numeric / 1000, 0), 0) from e where type = 'leave' and duration_ms between 0 and 3600000),
      'series', (select coalesce(jsonb_agg(jsonb_build_object('t', to_char(g, v_fmt), 'pageviews', coalesce(b.pv, 0), 'visitors', coalesce(b.vi, 0), 'sessions', coalesce(b.se, 0)) order by g), '[]'::jsonb)
                 from generate_series(date_trunc(v_bucket, p_from at time zone 'Africa/Lagos'), date_trunc(v_bucket, (p_to - interval '1 second') at time zone 'Africa/Lagos'), ('1 ' || v_bucket)::interval) g
                 left join b on b.t = g)
    ) into r;

  elsif p_kind = 'pages' then
    with e as (select * from web_ev(p_from, p_to, p_f)),
    pv as (select * from e where type = 'pageview'),
    one as (select session_id from pv group by session_id having count(*) = 1),
    ex as (select path, count(*) n from (select distinct on (session_id) session_id, path from pv order by session_id, ts desc) l group by path),
    lv as (select path, avg(duration_ms) filter (where duration_ms between 0 and 3600000) d, avg(scroll_pct) sc from e where type = 'leave' group by path),
    agg as (
      select pv.path, max(pv.title) title, count(*) views, count(distinct pv.visitor_id) visitors, count(*) filter (where pv.is_entry) entries,
             count(*) filter (where pv.is_entry and pv.session_id in (select session_id from one)) bounces
      from pv group by pv.path order by views desc limit 200)
    select jsonb_build_object('pages', coalesce(jsonb_agg(jsonb_build_object(
        'path', a.path, 'title', a.title, 'views', a.views, 'visitors', a.visitors, 'entries', a.entries, 'exits', coalesce(ex.n, 0),
        'bounceRate', case when a.entries > 0 then round(100.0 * a.bounces / a.entries, 1) end,
        'exitRate', round(100.0 * coalesce(ex.n, 0) / nullif(a.views, 0), 1),
        'avgTimeSec', round(coalesce(lv.d, 0)::numeric / 1000, 0), 'avgScroll', round(coalesce(lv.sc, 0)::numeric, 0)) order by a.views desc), '[]'::jsonb),
      'notFound', (select coalesce(jsonb_agg(jsonb_build_object('path', path, 'hits', n) order by n desc), '[]'::jsonb)
                   from (select path, count(*) n from e where type = 'event' and name = 'not_found' group by path order by n desc limit 50) nf))
    into r
    from agg a left join ex on ex.path = a.path left join lv on lv.path = a.path;

  elsif p_kind = 'sources' then
    with e as (select * from web_ev(p_from, p_to, p_f)),
    s as (select session_id,
                 (array_agg(channel order by ts))[1] ch, (array_agg(referrer_host order by ts))[1] ref,
                 (array_agg(utm_source order by ts))[1] us, (array_agg(utm_medium order by ts))[1] um, (array_agg(utm_campaign order by ts))[1] uc,
                 min(visitor_id::text) vid, count(*) filter (where type = 'pageview') pvs, max(ts) - min(ts) dur, bool_or(type = 'event') ev,
                 bool_or(type = 'event' and name = 'sign_up') su,
                 bool_or((type = 'event' and name in ('inspection_booked', 'purchase', 'payment_success')) or (type = 'pageview' and path like '/inspection/successful%')) conv
          from e group by session_id),
    g as (select *, (pvs <= 1 and not ev and dur < interval '10 seconds') bounced from s)
    select jsonb_build_object(
      'channels', (select coalesce(jsonb_agg(x order by (x->>'sessions')::int desc), '[]'::jsonb) from (
          select jsonb_build_object('key', coalesce(ch, 'Direct'), 'sessions', count(*), 'visitors', count(distinct vid), 'bounceRate', round(100.0 * count(*) filter (where bounced) / nullif(count(*), 0), 1),
                 'signUps', count(*) filter (where su), 'conversions', count(*) filter (where conv), 'conversionRate', round(100.0 * count(*) filter (where conv or su) / nullif(count(*), 0), 2)) x
          from g group by coalesce(ch, 'Direct')) c),
      'referrers', (select coalesce(jsonb_agg(jsonb_build_object('key', ref, 'sessions', n, 'signUps', su) order by n desc), '[]'::jsonb)
                    from (select ref, count(*) n, count(*) filter (where su) su from g where ref is not null group by ref order by n desc limit 100) r1),
      'campaigns', (select coalesce(jsonb_agg(jsonb_build_object('source', us, 'medium', um, 'campaign', uc, 'sessions', n, 'signUps', su, 'conversions', cv) order by n desc), '[]'::jsonb)
                    from (select us, um, uc, count(*) n, count(*) filter (where su) su, count(*) filter (where conv) cv from g where us is not null or uc is not null group by 1, 2, 3 order by n desc limit 100) c2)
    ) into r;

  elsif p_kind = 'audience' then
    with e as (select * from web_ev(p_from, p_to, p_f)),
    vis as (select visitor_id, bool_or(is_new_visitor) nw from e group by visitor_id)
    select jsonb_build_object(
      'devices', web_top(p_from, p_to, p_f, 'device', 10), 'browsers', web_top(p_from, p_to, p_f, 'browser', 20), 'os', web_top(p_from, p_to, p_f, 'os', 20),
      'countries', web_top(p_from, p_to, p_f, 'country', 50), 'regions', web_top(p_from, p_to, p_f, 'region', 50), 'cities', web_top(p_from, p_to, p_f, 'city', 50),
      'languages', web_top(p_from, p_to, p_f, 'lang', 20), 'roles', (select coalesce(jsonb_agg(jsonb_build_object('key', k, 'visitors', v, 'pageviews', p) order by v desc), '[]'::jsonb)
          from (select coalesce(role, 'guest') k, count(distinct visitor_id) v, count(*) filter (where type = 'pageview') p from e group by 1) x),
      'screens', (select coalesce(jsonb_agg(jsonb_build_object('key', k, 'visitors', v) order by v desc), '[]'::jsonb)
          from (select case when screen_w is null then 'unknown' when screen_w < 480 then 'Phone (< 480px)' when screen_w < 768 then 'Large phone (480–767px)'
                            when screen_w < 1024 then 'Tablet (768–1023px)' when screen_w < 1440 then 'Laptop (1024–1439px)' else 'Desktop (1440px +)' end k,
                       count(distinct visitor_id) v from e group by 1) x),
      'newVsReturning', jsonb_build_object('new', (select count(*) from vis where nw), 'returning', (select count(*) from vis where not nw)),
      'heatmap', (select coalesce(jsonb_agg(jsonb_build_array(d, h, n)), '[]'::jsonb) from (
          select extract(isodow from ts at time zone 'Africa/Lagos')::int d, extract(hour from ts at time zone 'Africa/Lagos')::int h, count(*) n
          from e where type = 'pageview' group by 1, 2) x),
      'topUsers', (select coalesce(jsonb_agg(jsonb_build_object('userId', u.user_id, 'name', trim(coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, '')), 'email', p.email, 'role', u.role,
                     'pageviews', u.n, 'lastSeen', u.last) order by u.n desc), '[]'::jsonb)
          from (select user_id, max(role) role, count(*) n, max(ts) last from e where user_id is not null and type = 'pageview' group by user_id order by n desc limit 25) u
          left join profiles p on p.id = u.user_id)
    ) into r;

  elsif p_kind = 'events' then
    with e as (select * from web_ev(p_from, p_to, p_f))
    select jsonb_build_object(
      'events', (select coalesce(jsonb_agg(jsonb_build_object('name', name, 'count', n, 'visitors', v, 'sessions', s) order by n desc), '[]'::jsonb)
                 from (select name, count(*) n, count(distinct visitor_id) v, count(distinct session_id) s from e where type = 'event' group by name order by n desc limit 100) x),
      'labels', (select coalesce(jsonb_agg(jsonb_build_object('name', name, 'label', label, 'count', n) order by n desc), '[]'::jsonb)
                 from (select name, props->>'label' label, count(*) n from e where type = 'event' and props ? 'label' group by 1, 2 order by n desc limit 100) x),
      'searches', (select coalesce(jsonb_agg(jsonb_build_object('term', term, 'page', page, 'count', n, 'visitors', v) order by n desc), '[]'::jsonb)
                   from (select lower(trim(coalesce(props->>'q', props->>'location', props->>'area', props->>'search'))) term, split_part(path, '/', 2) page, count(*) n, count(distinct visitor_id) v
                         from e where type = 'pageview' and coalesce(props->>'q', props->>'location', props->>'area', props->>'search') is not null group by 1, 2 order by n desc limit 100) x),
      'listings', (select coalesce(jsonb_agg(jsonb_build_object('path', path, 'views', n, 'visitors', v) order by n desc), '[]'::jsonb)
                   from (select path, count(*) n, count(distinct visitor_id) v from e where type = 'pageview' and (path like '/property/%' or path like '/stays/%' or path like '/developments/%')
                         group by path order by n desc limit 50) x),
      'scroll', (select coalesce(jsonb_agg(jsonb_build_object('key', k, 'pages', n) order by k), '[]'::jsonb)
                 from (select case when scroll_pct >= 90 then '90–100%' when scroll_pct >= 75 then '75–89%' when scroll_pct >= 50 then '50–74%' when scroll_pct >= 25 then '25–49%' else '0–24%' end k, count(*) n
                       from e where type = 'leave' and scroll_pct is not null group by 1) x)
    ) into r;

  elsif p_kind = 'funnel' then
    -- Ordered steps: a session counts for step N only if it reached step N-1 earlier. Custom steps come in p_f->steps
    -- as [{ "label", "type": "path" | "event", "value" }] (path values may end in *).
    v_steps := coalesce(p_f->'steps', '[
      {"label": "Visited the site", "type": "path", "value": "*"},
      {"label": "Viewed a listing or project", "type": "path", "value": "/property/*|/stays/*|/developments/*"},
      {"label": "Opened sign-up or sign-in", "type": "path", "value": "/signup*|/signin*|/login*|/register*"},
      {"label": "Signed up or signed in", "type": "event", "value": "sign_up|login"},
      {"label": "Booked or paid", "type": "event", "value": "inspection_booked|purchase|payment_success"}
    ]'::jsonb);
    create temp table if not exists _wf_prev (session_id uuid primary key, t timestamptz) on commit drop;
    create temp table if not exists _wf_next (session_id uuid primary key, t timestamptz) on commit drop;
    truncate _wf_prev; truncate _wf_next;
    for v_step in select * from jsonb_array_elements(v_steps) loop
      v_i := v_i + 1;
      truncate _wf_next;
      insert into _wf_next
      select e.session_id, min(e.ts) from web_ev(p_from, p_to, p_f - 'steps') e
      where (case when v_step->>'type' = 'event'
                  then e.type = 'event' and e.name = any (string_to_array(v_step->>'value', '|'))
                  else e.type = 'pageview' and exists (select 1 from unnest(string_to_array(v_step->>'value', '|')) pat
                         where e.path = pat or (right(pat, 1) = '*' and e.path like replace(left(pat, length(pat) - 1), '_', '\_') || '%')) end)
        and (v_i = 1 or exists (select 1 from _wf_prev p where p.session_id = e.session_id and p.t <= e.ts))
      group by e.session_id;
      select count(*) into v_n from _wf_next;
      v_out := v_out || jsonb_build_array(jsonb_build_object('label', coalesce(v_step->>'label', v_step->>'value'), 'sessions', v_n));
      truncate _wf_prev; insert into _wf_prev select * from _wf_next;
    end loop;
    r := jsonb_build_object('steps', v_out);

  elsif p_kind = 'vitals' then
    with v as (select * from web_ev(p_from, p_to, p_f) where type = 'vital' and name in ('LCP', 'INP', 'CLS', 'FCP', 'TTFB')),
    th as (select * from (values ('LCP', 2500, 4000), ('INP', 200, 500), ('CLS', 0.1, 0.25), ('FCP', 1800, 3000), ('TTFB', 800, 1800)) t(name, good, poor))
    select jsonb_build_object(
      'metrics', (select coalesce(jsonb_agg(m order by m->>'name'), '[]'::jsonb) from (
          select jsonb_build_object('name', v.name, 'p75', round(percentile_cont(0.75) within group (order by v.value)::numeric, 3), 'samples', count(*),
                   'good', count(*) filter (where v.value <= th.good), 'needsImprovement', count(*) filter (where v.value > th.good and v.value <= th.poor), 'poor', count(*) filter (where v.value > th.poor),
                   'goodThreshold', th.good, 'poorThreshold', th.poor) m
          from v join th on th.name = v.name group by v.name, th.good, th.poor) mm),
      'byPage', (select coalesce(jsonb_agg(x order by (x->>'samples')::int desc), '[]'::jsonb) from (
          select jsonb_build_object('path', path, 'samples', count(*),
                   'LCP', round((percentile_cont(0.75) within group (order by value) filter (where name = 'LCP'))::numeric, 0),
                   'INP', round((percentile_cont(0.75) within group (order by value) filter (where name = 'INP'))::numeric, 0),
                   'CLS', round((percentile_cont(0.75) within group (order by value) filter (where name = 'CLS'))::numeric, 3),
                   'TTFB', round((percentile_cont(0.75) within group (order by value) filter (where name = 'TTFB'))::numeric, 0)) x
          from v group by path order by count(*) desc limit 50) p),
      'byDevice', (select coalesce(jsonb_agg(jsonb_build_object('device', device, 'samples', n, 'LCP', lcp, 'INP', inp, 'CLS', cls)), '[]'::jsonb) from (
          select coalesce(device, 'unknown') device, count(*) n,
                 round((percentile_cont(0.75) within group (order by value) filter (where name = 'LCP'))::numeric, 0) lcp,
                 round((percentile_cont(0.75) within group (order by value) filter (where name = 'INP'))::numeric, 0) inp,
                 round((percentile_cont(0.75) within group (order by value) filter (where name = 'CLS'))::numeric, 3) cls
          from v group by 1) d)
    ) into r;

  elsif p_kind = 'errors' then
    with e as (select * from web_ev(p_from, p_to, p_f) where type = 'error')
    select jsonb_build_object('errors', coalesce(jsonb_agg(jsonb_build_object('message', name, 'count', n, 'sessions', s, 'lastSeen', last, 'paths', paths, 'source', src, 'browsers', brs) order by n desc), '[]'::jsonb),
                              'total', (select count(*) from e))
    into r from (
      select name, count(*) n, count(distinct session_id) s, max(ts) last, (array_agg(distinct path))[1:5] paths, max(props->>'src') src, (array_agg(distinct browser))[1:5] brs
      from e group by name order by n desc limit 100) x;

  elsif p_kind = 'realtime' then
    with e as (select * from web_events where ts > now() - interval '30 minutes')
    select jsonb_build_object(
      'activeVisitors', (select count(distinct visitor_id) from e where ts > now() - interval '5 minutes'),
      'activeSignedIn', (select count(distinct visitor_id) from e where ts > now() - interval '5 minutes' and user_id is not null),
      'pagesNow', (select coalesce(jsonb_agg(jsonb_build_object('path', path, 'visitors', n) order by n desc), '[]'::jsonb) from (
          select path, count(*) n from (select distinct on (visitor_id) visitor_id, path from e where type = 'pageview' and ts > now() - interval '5 minutes' order by visitor_id, ts desc) l
          group by path order by n desc limit 20) x),
      'perMinute', (select coalesce(jsonb_agg(jsonb_build_object('t', to_char(g, 'HH24:MI'), 'pageviews', coalesce(m.n, 0)) order by g), '[]'::jsonb)
          from generate_series(date_trunc('minute', now() at time zone 'Africa/Lagos') - interval '29 minutes', date_trunc('minute', now() at time zone 'Africa/Lagos'), interval '1 minute') g
          left join (select date_trunc('minute', ts at time zone 'Africa/Lagos') t, count(*) n from e where type = 'pageview' group by 1) m on m.t = g),
      'countries', (select coalesce(jsonb_agg(jsonb_build_object('key', k, 'visitors', n) order by n desc), '[]'::jsonb) from (
          select coalesce(country, 'unknown') k, count(distinct visitor_id) n from e where ts > now() - interval '5 minutes' group by 1 order by 2 desc limit 10) x),
      'recent', (select coalesce(jsonb_agg(jsonb_build_object('ts', ts, 'type', type, 'path', path, 'name', name, 'country', country, 'city', city, 'device', device, 'channel', channel, 'signedIn', user_id is not null) order by ts desc), '[]'::jsonb)
          from (select * from e where type in ('pageview', 'event', 'error') order by ts desc limit 50) x)
    ) into r;

  else
    raise exception 'unknown report %', p_kind;
  end if;
  return r;
end $$;

/** Deletes raw events older than p_days (run daily). */
create or replace function web_events_purge(p_days int default 400) returns bigint language sql as $$
  with d as (delete from web_events where ts < now() - make_interval(days => p_days) returning 1) select count(*) from d
$$;

revoke all on function web_report(text, timestamptz, timestamptz, jsonb) from anon, authenticated;
revoke all on function web_ev(timestamptz, timestamptz, jsonb) from anon, authenticated;
revoke all on function web_top(timestamptz, timestamptz, jsonb, text, int) from anon, authenticated;
revoke all on function web_events_purge(int) from anon, authenticated;
