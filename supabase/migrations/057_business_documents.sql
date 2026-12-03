-- 057 Quotes and invoices for business roles (landlords, estate managers, agents, developers, artisans) to their own
-- clients, outside platform jobs. Documents only: no money moves through RentCreeb; payments are recorded by the
-- issuer. Each document has a private share token for the client's view at rentcreeb.com/d/<token>, where a quote can
-- be accepted or declined. Numbers are per issuer and kind (QT-0001, INV-0001). Re-runnable.

create table if not exists biz_documents (
  id uuid primary key default gen_random_uuid(),
  issuer_id uuid not null references profiles(id) on delete cascade,
  kind text not null check (kind in ('quote', 'invoice')),
  number text not null check (char_length(number) <= 30),
  status text not null default 'draft' check (status in ('draft', 'sent', 'accepted', 'declined', 'partially_paid', 'paid', 'void')),
  business_name text check (char_length(business_name) <= 120),
  client_name text not null check (char_length(client_name) between 1 and 120),
  client_email text check (char_length(client_email) <= 200),
  client_phone text check (char_length(client_phone) <= 30),
  client_address text check (char_length(client_address) <= 300),
  client_user_id uuid references profiles(id) on delete set null,
  lines jsonb not null default '[]'::jsonb,           -- [{ description, qty, unitKobo }]
  discount_kobo bigint not null default 0 check (discount_kobo >= 0),
  vat_pct numeric(5, 2) not null default 0 check (vat_pct between 0 and 100),
  subtotal_kobo bigint not null default 0 check (subtotal_kobo >= 0),
  vat_kobo bigint not null default 0 check (vat_kobo >= 0),
  total_kobo bigint not null default 0 check (total_kobo >= 0),
  paid_kobo bigint not null default 0 check (paid_kobo >= 0),
  issue_date date not null default current_date,
  due_date date, valid_until date,
  notes text check (char_length(notes) <= 2000),
  terms text check (char_length(terms) <= 2000),
  property_id uuid references properties(id) on delete set null,
  from_quote_id uuid references biz_documents(id) on delete set null,
  public_token text not null unique,
  sent_at timestamptz, viewed_at timestamptz, decided_at timestamptz, decided_by_name text,
  paid_at timestamptz, payment_method text check (payment_method is null or payment_method in ('bank_transfer', 'cash', 'pos', 'cheque', 'other')),
  payment_ref text check (char_length(payment_ref) <= 120),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (issuer_id, kind, number)
);
create index if not exists biz_documents_issuer_idx on biz_documents (issuer_id, created_at desc);
create index if not exists biz_documents_client_idx on biz_documents (client_user_id) where client_user_id is not null;
alter table biz_documents enable row level security;
