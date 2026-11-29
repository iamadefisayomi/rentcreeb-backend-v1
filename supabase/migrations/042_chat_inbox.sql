-- Messages tab: last message + unread count for all of a user's conversations in ONE call (was 2 queries per
-- conversation). Used by GET /conversations; the API falls back to the old per-conversation queries until this runs.
create or replace function chat_inbox(p_user uuid)
returns table (conversation_id uuid, last_message jsonb, unread int)
language sql stable security definer set search_path = public as $$
  select c.id,
    (select to_jsonb(m) from messages m where m.conversation_id = c.id order by m.created_at desc limit 1),
    (select count(*)::int from messages m where m.conversation_id = c.id and m.sender_id <> p_user and m.read_at is null)
  from conversations c
  where c.participant_a = p_user or c.participant_b = p_user;
$$;
revoke all on function chat_inbox(uuid) from public, anon, authenticated;

-- Unread counts only look at unread messages: keep that set small and indexed.
create index if not exists messages_unread_idx on messages (conversation_id) where read_at is null;
-- Conversations are looked up by either participant.
create index if not exists conversations_participant_a_idx on conversations (participant_a);
create index if not exists conversations_participant_b_idx on conversations (participant_b);
