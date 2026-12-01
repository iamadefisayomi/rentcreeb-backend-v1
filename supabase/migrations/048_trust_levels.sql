-- 048: Trust levels (Commercial & Ecosystem Master Plan §13). Each badge says exactly what was checked:
--   account registered · contact verified (phone) · identity verified (NIN + selfie, existing) · business verified (CAC /
--   licence reviewed by RentCreeb) · listing authority reviewed (per listing) · property inspection (per listing, with
--   date, scope and findings) · transaction history (computed from completed RentCreeb transactions).
-- Badges never claim more than the check: identity ≠ ownership; authority review ≠ title guarantee; an inspection may
-- not find every defect. Re-runnable.

-- Business verification (agents, landlords, estate managers, developers, artisans with a registered business).
alter table profiles add column if not exists business_status text not null default 'none';
alter table profiles drop constraint if exists profiles_business_status_check;
alter table profiles add constraint profiles_business_status_check check (business_status in ('none', 'submitted', 'verified', 'rejected'));
alter table profiles add column if not exists business_verified_at timestamptz;
alter table profiles add column if not exists business_note text;          -- what was reviewed (e.g. "CAC RC 123456"), or why rejected

-- Listing authority: the lister's right to advertise this property (owner, or written authority from the owner).
alter table properties add column if not exists authority_status text not null default 'none';
alter table properties drop constraint if exists properties_authority_status_check;
alter table properties add constraint properties_authority_status_check check (authority_status in ('none', 'submitted', 'reviewed', 'rejected'));
alter table properties add column if not exists authority_basis text;      -- owner | agent_mandate | manager_contract
alter table properties add column if not exists authority_note text;
alter table properties add column if not exists authority_reviewed_at timestamptz;

-- Property inspection by RentCreeb (or an authorised inspector): date, scope and findings are always shown together.
alter table properties add column if not exists inspected_at timestamptz;
alter table properties add column if not exists inspection_scope text;
alter table properties add column if not exists inspection_findings text;

-- Authority documents (mandate / letter of authority) alongside title, survey and agreement.
alter table property_documents drop constraint if exists property_documents_doc_type_check;
alter table property_documents add constraint property_documents_doc_type_check check (doc_type in ('title', 'survey', 'agreement', 'authority', 'other'));
