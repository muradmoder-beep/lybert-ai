-- Run after the idempotency migration in a disposable database or Supabase branch.
-- All rows created by this test are rolled back.
begin;

do $$
declare
  v_id bigint := 900000000000000000 + floor(random() * 1000000000)::bigint;
  v_state text;
  v_response text;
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
end;
$$;

rollback;
