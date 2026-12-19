-- 067: SEO administration and content.
--   seo_settings   global search settings edited in Admin → SEO (one row per key)
--   seo_pages      per-address overrides: title, description, social image, noindex, original intro text
--   seo_redirects  admin-managed redirects (internal paths only; enforced in code and by a check here)
--   articles       guides / blog posts written and published by staff
--   properties.seo_exclude  keep one listing out of search and sitemaps without unlisting it
-- All server-only (service role): RLS on, no policies. Safe to re-run.

create table if not exists seo_settings (
  key text primary key,
  value jsonb not null,
  updated_by uuid references profiles(id) on delete set null,
  updated_at timestamptz not null default now()
);

create table if not exists seo_pages (
  path text primary key check (path ~ '^/[A-Za-z0-9/_\-.]*$' and length(path) <= 300),
  title text check (length(title) <= 120),
  description text check (length(description) <= 320),
  og_image text check (og_image is null or og_image ~ '^https://'),
  noindex boolean not null default false,
  intro text check (length(intro) <= 4000),
  updated_by uuid references profiles(id) on delete set null,
  updated_at timestamptz not null default now()
);

create table if not exists seo_redirects (
  id uuid primary key default gen_random_uuid(),
  from_path text not null unique check (from_path ~ '^/[A-Za-z0-9/_\-.]*$' and length(from_path) <= 300),
  -- Internal paths only: an absolute URL here would make the site an open redirect.
  to_path text check (to_path is null or (to_path ~ '^/[A-Za-z0-9/_\-.?=&]*$' and to_path !~ '^//' and length(to_path) <= 300)),
  status int not null default 301 check (status in (301, 302, 410)),
  active boolean not null default true,
  hits int not null default 0,
  note text,
  created_by uuid references profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  check (status = 410 or to_path is not null)
);

create table if not exists articles (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(slug) <= 100),
  title text not null check (length(title) between 5 and 160),
  seo_title text check (length(seo_title) <= 70),
  description text check (length(description) <= 320),
  excerpt text check (length(excerpt) <= 600),
  body_md text not null default '',
  cover_url text check (cover_url is null or cover_url ~ '^https://'),
  cover_alt text check (length(cover_alt) <= 200),
  author_name text not null default 'RentCreeb team',
  category text not null default 'guides',
  tags text[] not null default '{}',
  status text not null default 'draft' check (status in ('draft', 'scheduled', 'published', 'archived')),
  publish_at timestamptz,
  published_at timestamptz,
  noindex boolean not null default false,
  canonical_url text check (canonical_url is null or canonical_url ~ '^https://'),
  related_paths text[] not null default '{}',
  ai_assisted boolean not null default false,
  reviewed_by uuid references profiles(id) on delete set null,
  created_by uuid references profiles(id) on delete set null,
  updated_by uuid references profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists articles_live_idx on articles (status, publish_at desc);

alter table properties add column if not exists seo_exclude boolean not null default false;

alter table seo_settings enable row level security;
alter table seo_pages enable row level security;
alter table seo_redirects enable row level security;
alter table articles enable row level security;
