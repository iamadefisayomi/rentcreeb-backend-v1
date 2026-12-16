-- 064: direct chats with an agent, estate manager or landlord from their public profile ("Message" / "Call" on
-- /agents/<id> and the app's agent profile). context_type 'agent', context_id = the agent's user id. All contact stays
-- on RentCreeb: profiles never show phone numbers or emails. Safe to run more than once.
do $$ declare c text[]; begin
  select coalesce(array_agg(distinct context_type), '{}') into c from conversations;
  alter table conversations drop constraint if exists conversations_context_type_check;
  execute format('alter table conversations add constraint conversations_context_type_check check (context_type = any (%L::text[]))',
    (select array_agg(distinct x) from unnest(c || array['booking','job','support','roommate','property','project','shortlet','cotenancy','agent']::text[]) x));
end $$;
