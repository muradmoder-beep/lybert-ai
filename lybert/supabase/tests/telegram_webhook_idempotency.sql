-- Run after the idempotency migration in a disposable database or Supabase branch.
-- All rows created by this test are rolled back.
begin;

do $$
declare
  v_id bigint := 900000000000000000 + floor(random() * 1000000000)::bigint;
  v_state text;
  v_response text;
  v_chat_id bigint := -(900000000000000000 + floor(random() * 1000000000)::bigint);
  v_conversation_count integer;
  v_conversation_id uuid;
begin
  select state into v_state
  from public.claim_telegram_update(v_id, 123456789);
  if v_state <> 'claimed' then
    raise exception 'Expected first delivery to be claimed, got %', v_state;
  end if;

  select state into v_state
  from public.claim_telegram_update(v_id, 123456789);
  if v_state <> 'processing' then
    raise exception 'Expected concurrent duplicate to be processing, got %', v_state;
  end if;

  if not public.complete_telegram_update(v_id, 'cached reply') then
    raise exception 'Expected update completion to succeed';
  end if;

  select state, response_text into v_state, v_response
  from public.claim_telegram_update(v_id, 123456789);
  if v_state <> 'completed' or v_response <> 'cached reply' then
    raise exception 'Expected completed update with cached reply, got state=% response=%', v_state, v_response;
  end if;

  v_id := v_id + 1;
  select state into v_state
  from public.claim_telegram_update(v_id, 123456789);
  if v_state <> 'claimed' then
    raise exception 'Expected retry test update to be claimed, got %', v_state;
  end if;

  if not public.release_telegram_update(v_id) then
    raise exception 'Expected update release to succeed';
  end if;

  select state into v_state
  from public.claim_telegram_update(v_id, 123456789);
  if v_state <> 'claimed' then
    raise exception 'Expected released update to be reclaimable, got %', v_state;
  end if;

  -- Message-level unique keys prevent duplicate history rows if a request is retried mid-flight.
  v_id := v_id + 1;
  insert into public.telegram_profiles(chat_id, first_name)
  values (v_chat_id, 'Test');
  insert into public.telegram_conversations(chat_id, title, is_active)
  values (v_chat_id, 'Idempotency test', true)
  returning id into v_conversation_id;
  insert into public.telegram_messages(conversation_id, chat_id, role, content, telegram_update_id)
  values (v_conversation_id, v_chat_id, 'user', 'test user message', v_id);
  begin
    insert into public.telegram_messages(conversation_id, chat_id, role, content, telegram_update_id)
    values (v_conversation_id, v_chat_id, 'user', 'duplicate user message', v_id);
    raise exception 'Expected duplicate telegram_update_id to be rejected';
  exception when unique_violation then
    null;
  end;
  insert into public.telegram_messages(conversation_id, chat_id, role, content, reply_to_update_id)
  values (v_conversation_id, v_chat_id, 'assistant', 'test assistant reply', v_id);
  begin
    insert into public.telegram_messages(conversation_id, chat_id, role, content, reply_to_update_id)
    values (v_conversation_id, v_chat_id, 'assistant', 'duplicate assistant reply', v_id);
    raise exception 'Expected duplicate reply_to_update_id to be rejected';
  exception when unique_violation then
    null;
  end;

  -- /new must create exactly one conversation even if its Edge Function response is retried.
  v_id := v_id + 1;
  select state into v_state from public.claim_telegram_update(v_id, v_chat_id);
  if v_state <> 'claimed' then
    raise exception 'Expected /new update to be claimed, got %', v_state;
  end if;
  v_response := public.start_new_telegram_conversation(v_id, v_chat_id, null, 'Test', null);
  if v_response is null then
    raise exception 'Expected /new to return a response';
  end if;
  if public.start_new_telegram_conversation(v_id, v_chat_id, null, 'Test', null) <> v_response then
    raise exception 'Expected /new retry to return the cached response';
  end if;
  select count(*) into v_conversation_count
  from public.telegram_conversations
  where chat_id = v_chat_id and is_active = true;
  if v_conversation_count <> 1 then
    raise exception 'Expected one active conversation after /new retry, got %', v_conversation_count;
  end if;

  -- /forget must delete once and replay the original result on retry.
  v_chat_id := v_chat_id - 1;
  v_id := v_id + 1;
  insert into public.telegram_profiles(chat_id, first_name)
  values (v_chat_id, 'Forget test');
  insert into public.telegram_memories(chat_id, content, category, importance)
  values (v_chat_id, 'idempotency test memory', 'general', 1);
  select state into v_state from public.claim_telegram_update(v_id, v_chat_id);
  if v_state <> 'claimed' then
    raise exception 'Expected /forget update to be claimed, got %', v_state;
  end if;
  v_response := public.forget_telegram_memories(v_id, v_chat_id, 'idempotency test');
  if v_response <> 'Удалено воспоминаний: 1.' then
    raise exception 'Expected /forget to delete one memory, got %', v_response;
  end if;
  if public.forget_telegram_memories(v_id, v_chat_id, 'idempotency test') <> v_response then
    raise exception 'Expected /forget retry to return the cached response';
  end if;
end;
$$;

rollback;
