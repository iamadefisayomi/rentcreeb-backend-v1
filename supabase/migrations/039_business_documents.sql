-- Business documents for agents, landlords and estate managers (website "Professional details" and the app's
-- My Documents): CAC certificate, agent licence, agreement templates and other certificates. Same private storage
-- and short-lived links as the existing personal documents.
alter table user_documents drop constraint if exists user_documents_category_check;
alter table user_documents add constraint user_documents_category_check
  check (category in ('lease', 'id', 'receipt', 'utility', 'letter', 'other', 'cac', 'license', 'agreement', 'certificate'));
