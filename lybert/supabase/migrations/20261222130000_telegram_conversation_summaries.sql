-- Store a compact rolling summary for each Telegram conversation.
-- The summary is private conversation context and remains behind the existing RLS rules.
alter table public.telegram_conversations
  add column if not exists memory_summary text not null default '',
  add column if not exists summarized_through timestamptz;

alter table public.telegram_conversations
  add constraint telegram_conversations_memory_summary_size
  check (char_length(memory_summary) <= 2400) not valid;

alter table public.telegram_conversations
  validate constraint telegram_conversations_memory_summary_size;
