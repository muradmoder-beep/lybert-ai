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

revoke all on function public.claim_telegram_update(bigint, bigint) from public, anon, authenticated;
revoke all on function public.complete_telegram_update(bigint, text) from public, anon, authenticated;
revoke all on function public.release_telegram_update(bigint) from public, anon, authenticated;
grant execute on function public.claim_telegram_update(bigint, bigint) to service_role;
grant execute on function public.complete_telegram_update(bigint, text) to service_role;
grant execute on function public.release_telegram_update(bigint) to service_role;
