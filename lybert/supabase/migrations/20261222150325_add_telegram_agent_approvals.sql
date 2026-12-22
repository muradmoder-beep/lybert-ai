create table public.telegram_agent_approvals (
  id text primary key,
  chat_id bigint not null references public.telegram_profiles(chat_id) on delete cascade,
  user_id text not null,
  tool_name text not null check (char_length(tool_name) between 1 and 120),
  input jsonb not null check (jsonb_typeof(input) = 'object'),
  summary text not null check (char_length(summary) between 1 and 500),
  plan_hash text not null check (plan_hash ~ '^[0-9a-f]{64}$'),
  status text not null default 'pending'
    check (status in ('pending', 'rejected', 'expired', 'executing', 'completed', 'failed')),
  expires_at timestamptz not null,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  check (expires_at > created_at)
);

create index telegram_agent_approvals_chat_user_status_idx
  on public.telegram_agent_approvals (chat_id, user_id, status, expires_at);

alter table public.telegram_agent_approvals enable row level security;
revoke all on table public.telegram_agent_approvals from public, anon, authenticated;
grant select, insert, update, delete on table public.telegram_agent_approvals to service_role;

create or replace function public.claim_telegram_agent_approval(
  p_approval_id text,
  p_chat_id bigint,
  p_user_id text,
  p_plan_hash text
)
returns setof public.telegram_agent_approvals
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_now timestamptz := clock_timestamp();
begin
  update public.telegram_agent_approvals as a
  set status = 'expired', updated_at = v_now
  where a.id = p_approval_id
    and a.chat_id = p_chat_id
    and a.user_id = p_user_id
    and a.status = 'pending'
    and a.expires_at <= v_now;

  return query
    update public.telegram_agent_approvals as a
    set status = 'executing', updated_at = v_now
    where a.id = p_approval_id
      and a.chat_id = p_chat_id
      and a.user_id = p_user_id
      and a.plan_hash = p_plan_hash
      and a.status = 'pending'
      and a.expires_at > v_now
    returning a.*;
end;
$$;

create or replace function public.reject_telegram_agent_approval(
  p_approval_id text,
  p_chat_id bigint,
  p_user_id text
)
returns text
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_status text;
  v_now timestamptz := clock_timestamp();
begin
  update public.telegram_agent_approvals as a
  set status = case when a.expires_at <= v_now then 'expired' else 'rejected' end,
      updated_at = v_now
  where a.id = p_approval_id
    and a.chat_id = p_chat_id
    and a.user_id = p_user_id
    and a.status = 'pending'
  returning a.status into v_status;

  return coalesce(v_status, 'unavailable');
end;
$$;

revoke all on function public.claim_telegram_agent_approval(text, bigint, text, text) from public, anon, authenticated;
grant execute on function public.claim_telegram_agent_approval(text, bigint, text, text) to service_role;
revoke all on function public.reject_telegram_agent_approval(text, bigint, text) from public, anon, authenticated;
grant execute on function public.reject_telegram_agent_approval(text, bigint, text) to service_role;
