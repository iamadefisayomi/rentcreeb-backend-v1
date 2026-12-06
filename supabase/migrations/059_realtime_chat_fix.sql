-- 059: make live chat actually live. Idempotent: safe to run more than once. Run in the Supabase SQL editor.
--
-- The bug: the read rules for chat messages (001) and for the private typing channel (012) both check
-- "is this user in the conversation?" by reading public.conversations. But conversations has row level security
-- on and no rule letting users read it, so inside those checks the table looks empty and the answer is always no.
-- Result: Supabase Realtime connected fine but never delivered a single message or typing event, and the app sat
-- on its slow fallback polling (up to 30 s per message).
--
-- The fix: one SECURITY DEFINER helper that answers the membership question itself (it can see conversations),
-- used by every chat rule. It only ever says yes/no for the signed-in user, so nothing else is exposed.

create or replace function public.is_conversation_participant(p_conversation_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.conversations c
    where c.id = p_conversation_id
      and auth.uid() is not null
      and auth.uid() in (c.participant_a, c.participant_b)
  );
$$;
revoke all on function public.is_conversation_participant(uuid) from public, anon;
grant execute on function public.is_conversation_participant(uuid) to authenticated;

-- Same check for a channel name's id part (text: a malformed name is simply "no", never an error).
create or replace function public.is_chat_topic_participant(p_id text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.conversations c
    where c.id = (case when p_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_id::uuid end)
      and auth.uid() is not null
      and auth.uid() in (c.participant_a, c.participant_b)
  );
$$;
revoke all on function public.is_chat_topic_participant(text) from public, anon;
grant execute on function public.is_chat_topic_participant(text) to authenticated;

-- Messages: participants can read (and so receive live) the messages in their own conversations.
drop policy if exists "participants read messages" on public.messages;
create policy "participants read messages" on public.messages for select to authenticated
  using (public.is_conversation_participant(conversation_id));

-- Private typing channel "chat:<conversation id>": only the two participants may join, send or receive.
do $$ begin
  if exists (select 1 from information_schema.tables where table_schema = 'realtime' and table_name = 'messages') then
    execute 'drop policy if exists "chat participants receive" on realtime.messages';
    execute 'drop policy if exists "chat participants send" on realtime.messages';
    execute $p$
      create policy "chat participants receive" on realtime.messages for select to authenticated using (
        realtime.topic() like 'chat:%' and public.is_chat_topic_participant(split_part(realtime.topic(), ':', 2)))
    $p$;
    execute $p$
      create policy "chat participants send" on realtime.messages for insert to authenticated with check (
        realtime.topic() like 'chat:%' and public.is_chat_topic_participant(split_part(realtime.topic(), ':', 2)))
    $p$;
  end if;
end $$;

-- Realtime needs messages in its publication (001/012 added it; checked again here). The inbox listens to new
-- messages too, so conversations stays API-only.
do $$ begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'messages') then
    alter publication supabase_realtime add table public.messages;
  end if;
end $$;

-- Users read messages through the rule above; make sure the role can select at all (Supabase grants this by default).
grant select on public.messages to authenticated;
