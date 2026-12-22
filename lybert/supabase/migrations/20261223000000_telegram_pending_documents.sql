create table if not exists public.telegram_pending_documents (
  id uuid primary key default gen_random_uuid(),
  chat_id bigint not null,
  telegram_user_id text not null,
  telegram_file_id text not null,
  file_name text not null,
  mime_type text not null,
  file_size bigint not null check (file_size > 0 and file_size <= 5242880),
  created_at timestamptz not null default now(),
  consumed_at timestamptz,
  unique (chat_id, telegram_file_id)
);

create index if not exists telegram_pending_documents_owner_created_idx
  on public.telegram_pending_documents (chat_id, telegram_user_id, created_at desc)
  where consumed_at is null;

alter table public.telegram_pending_documents enable row level security;
revoke all on public.telegram_pending_documents from anon, authenticated;
grant all on public.telegram_pending_documents to service_role;
