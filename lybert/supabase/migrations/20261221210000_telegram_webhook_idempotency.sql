create table if not exists public.telegram_updates (
  update_id bigint primary key,
  chat_id bigint not null,
  status text not null check (status in ('processing', 'completed', 'failed')),
  response_text text,
  locked_at timestamptz,
  attempts integer not null default 1 check (attempts > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint telegram_updates_completed_response check (status <> 'completed' or response_text is not null)
);

create index if not exists telegram_updates_created_at_idx
  on public.telegram_updates (created_at);

alter table public.telegram_updates enable row level security;
revoke all on table public.telegram_updates from public, anon, authenticated;
grant all on table public.telegram_updates to service_role;

-- A retried Edge Function request reuses the same user message and assistant reply.
alter table public.telegram_messages
  add column if not exists telegram_update_id bigint,
  add column if not exists reply_to_update_id bigint;

create unique index if not exists telegram_messages_telegram_update_id_uidx
  on public.telegram_messages (telegram_update_id);

create unique index if not exists telegram_messages_reply_to_update_id_uidx
  on public.telegram_messages (reply_to_update_id);

create or replace function public.claim_telegram_update(p_update_id bigint, p_chat_id bigint)
returns table(state text, response_text text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.telegram_updates%rowtype;
begin
  -- Opportunistic bounded cleanup; update IDs are retained for seven days.
  delete from public.telegram_updates
  where update_id in (
    select update_id
    from public.telegram_updates
    where created_at < now() - interval '7 days'
    order by created_at
    limit 250
  );

  insert into public.telegram_updates(update_id, chat_id, status, locked_at, attempts)
  values (p_update_id, p_chat_id, 'processing', now(), 1)
  on conflict (update_id) do update
    set status = 'processing',
        locked_at = now(),
        updated_at = now(),
        attempts = public.telegram_updates.attempts + 1
    where public.telegram_updates.chat_id = excluded.chat_id
      and (
        public.telegram_updates.status = 'failed'
        or (
          public.telegram_updates.status = 'processing'
          and public.telegram_updates.locked_at < now() - interval '2 minutes'
        )
      )
  returning * into v_row;

  if found then
    return query select 'claimed'::text, null::text;
    return;
  end if;

  select * into v_row
  from public.telegram_updates
  where update_id = p_update_id;

  if not found then
    return query select 'conflict'::text, null::text;
  elsif v_row.chat_id <> p_chat_id then
    return query select 'conflict'::text, null::text;
  elsif v_row.status = 'completed' then
    return query select 'completed'::text, v_row.response_text;
  else
    return query select 'processing'::text, null::text;
  end if;
end;
$$;

create or replace function public.complete_telegram_update(p_update_id bigint, p_response_text text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.telegram_updates
  set status = 'completed',
      response_text = p_response_text,
      locked_at = null,
      updated_at = now()
  where update_id = p_update_id
    and status = 'processing';

  return found;
end;
$$;

create or replace function public.release_telegram_update(p_update_id bigint)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.telegram_updates
  set status = 'failed',
      locked_at = null,
      updated_at = now()
  where update_id = p_update_id
    and status = 'processing';

  return found;
end;
$$;

-- /new is a single transaction: retrying the same update cannot create another conversation.
create or replace function public.start_new_telegram_conversation(
  p_update_id bigint,
  p_chat_id bigint,
  p_username text,
  p_first_name text,
  p_last_name text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status text;
  v_response text;
begin
  select status, response_text into v_status, v_response
  from public.telegram_updates
  where update_id = p_update_id and chat_id = p_chat_id
  for update;

  if v_status = 'completed' then
    return v_response;
  end if;
  if v_status is distinct from 'processing' then
    raise exception 'Telegram update is not claimed';
  end if;

  insert into public.telegram_profiles(chat_id, username, first_name, last_name, updated_at)
  values (p_chat_id, p_username, p_first_name, p_last_name, now())
  on conflict (chat_id) do update
    set username = excluded.username,
        first_name = excluded.first_name,
        last_name = excluded.last_name,
        updated_at = now();

  update public.telegram_conversations
  set is_active = false, updated_at = now()
  where chat_id = p_chat_id and is_active = true;

  insert into public.telegram_conversations(chat_id, title, is_active)
  values (p_chat_id, 'Новый диалог', true);

  v_response := 'Начали новый диалог. Я сохраню важные факты о тебе и смогу учитывать их в следующих беседах.';
  update public.telegram_updates
  set status = 'completed', response_text = v_response, locked_at = null, updated_at = now()
  where update_id = p_update_id and chat_id = p_chat_id;

  return v_response;
end;
$$;

-- /forget deletes matching memories and records its reply atomically.
create or replace function public.forget_telegram_memories(
  p_update_id bigint,
  p_chat_id bigint,
  p_phrase text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status text;
  v_response text;
  v_deleted integer;
begin
  select status, response_text into v_status, v_response
  from public.telegram_updates
  where update_id = p_update_id and chat_id = p_chat_id
  for update;

  if v_status = 'completed' then
    return v_response;
  end if;
  if v_status is distinct from 'processing' then
    raise exception 'Telegram update is not claimed';
  end if;

  with deleted as (
    delete from public.telegram_memories
    where chat_id = p_chat_id
      and strpos(lower(content), lower(p_phrase)) > 0
    returning 1
  )
  select count(*) into v_deleted from deleted;

  v_response := case
    when v_deleted > 0 then 'Удалено воспоминаний: ' || v_deleted::text || '.'
    else 'Совпадающих воспоминаний не найдено.'
  end;

  update public.telegram_updates
  set status = 'completed', response_text = v_response, locked_at = null, updated_at = now()
  where update_id = p_update_id and chat_id = p_chat_id;

  return v_response;
end;
$$;

revoke all on function public.claim_telegram_update(bigint, bigint) from public, anon, authenticated;
revoke all on function public.complete_telegram_update(bigint, text) from public, anon, authenticated;
revoke all on function public.release_telegram_update(bigint) from public, anon, authenticated;
revoke all on function public.start_new_telegram_conversation(bigint, bigint, text, text, text) from public, anon, authenticated;
revoke all on function public.forget_telegram_memories(bigint, bigint, text) from public, anon, authenticated;
grant execute on function public.claim_telegram_update(bigint, bigint) to service_role;
grant execute on function public.complete_telegram_update(bigint, text) to service_role;
grant execute on function public.release_telegram_update(bigint) to service_role;
grant execute on function public.start_new_telegram_conversation(bigint, bigint, text, text, text) to service_role;
grant execute on function public.forget_telegram_memories(bigint, bigint, text) to service_role;
