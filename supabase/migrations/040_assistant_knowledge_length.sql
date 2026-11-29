-- Assistant team knowledge: allow long reference documents (e.g. a full product blueprint) in one article.
-- Active articles are added to the assistant's cached instructions, so very long ones still cost more per chat.
alter table assistant_knowledge drop constraint if exists assistant_knowledge_body_check;
alter table assistant_knowledge add constraint assistant_knowledge_body_check check (char_length(body) between 2 and 60000);
