begin;

-- A command key binds a submission. The receipt also binds its contents.
alter table public.ai_was_idempotency_keys
  add column if not exists plan_receipt text,
  add column if not exists plan_order bigint,
  add column if not exists plan_kind text,
  add column if not exists plan_dates date[];

create index if not exists idx_ai_plan_order
  on public.ai_was_idempotency_keys (user_id, plan_order desc) where plan_order is not null;
create index if not exists idx_ai_plan_receipt
  on public.ai_was_idempotency_keys (user_id, plan_receipt) where plan_receipt is not null;

-- Mutate and publish the receipt in one transaction. A null date set is a
-- delete-all barrier, including days on which there were no rows to delete.
create or replace function public.apply_chat_plan_command(
  p_user_id uuid, p_key text, p_hash text, p_receipt text, p_order bigint,
  p_kind text, p_dates date[], p_items jsonb
) returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  prior public.ai_was_idempotency_keys%rowtype;
  deleting boolean := p_items is null;
  result jsonb;
  workouts integer := 0;
  meals integer := 0;
  affected integer;
begin
  if p_user_id is null or nullif(p_key, '') is null or nullif(p_hash, '') is null
     or nullif(p_receipt, '') is null or coalesce(p_order, 0) <= 0
     or p_kind is null or p_kind not in ('workout', 'diet', 'all')
     or (p_dates is not null and (cardinality(p_dates) = 0 or array_position(p_dates, null) is not null))
     or (not deleting and (p_kind = 'all' or p_dates is null or jsonb_typeof(p_items) <> 'array')) then
    raise exception 'Invalid plan command' using errcode = '22023';
  end if;

  if not deleting and (
    select array_agg(distinct day order by day)
    from (
      select (case when p_kind = 'diet' then item->>'target_date' else item->>'day' end)::date as day
      from jsonb_array_elements(p_items) as item
    ) as targets
  ) is distinct from p_dates then
    raise exception 'Plan dates do not match items' using errcode = '22023';
  end if;

  -- Serialize competing chat sessions for this user, including all-date deletes.
  perform pg_advisory_xact_lock(hashtextextended('chat-plan:' || p_user_id::text, 0));
  select * into prior from public.ai_was_idempotency_keys where idempotency_key = p_key;
  if found then
    if prior.user_id <> p_user_id or prior.request_hash is distinct from p_hash
       or prior.plan_receipt is distinct from p_receipt then
      return jsonb_build_object('status', 409, 'body', jsonb_build_object('error', 'Command content mismatch.'));
    end if;
    return jsonb_build_object('status', prior.status_code, 'body', prior.response_body);
  end if;

  if exists (
    select 1 from public.ai_was_idempotency_keys
    where user_id = p_user_id and plan_order >= p_order
      and (plan_kind = 'all' or p_kind = 'all' or plan_kind = p_kind)
      and (plan_dates is null or p_dates is null or plan_dates && p_dates)
  ) then
    -- Repeating a rejected command with a later timestamp must not revive it.
    -- Keep the rejection out of the order index and successful receipt lookup.
    result := jsonb_build_object('error', 'Plan was superseded.');
    insert into public.ai_was_idempotency_keys (
      idempotency_key, user_id, operation, request_hash, plan_receipt,
      status, status_code, response_body, completed_at
    ) values (
      p_key, p_user_id, case when deleting then 'plan_delete' else 'plan_write' end,
      p_hash, p_receipt, 'completed', 412, result, now()
    );
    return jsonb_build_object('status', 412, 'body', result);
  end if;

  if deleting and p_kind in ('workout', 'all') then
    delete from public.exercise_items as child using public.user_exercise_plans as plan
      where child.exercise_id = plan.exercise_id and plan.user_id = p_user_id
        and (p_dates is null or plan.target_date = any(p_dates));
    delete from public.user_exercise_plans
      where user_id = p_user_id and (p_dates is null or target_date = any(p_dates));
    get diagnostics workouts = row_count;
    if exists (select 1 from public.user_exercise_plans
               where user_id = p_user_id and (p_dates is null or target_date = any(p_dates))) then
      raise exception 'Incomplete workout plan deletion';
    end if;
  end if;

  if p_kind in ('diet', 'all') then
    delete from public.user_meal_plans
      where user_id = p_user_id and (p_dates is null or target_date = any(p_dates));
    get diagnostics meals = row_count;
    if exists (select 1 from public.user_meal_plans
               where user_id = p_user_id and (p_dates is null or target_date = any(p_dates))) then
      raise exception 'Incomplete meal plan deletion';
    end if;
  end if;

  if deleting then
    result := jsonb_build_object('status', 'success', 'plan_type', p_kind,
      'target_scope', case when p_dates is null then 'all' else 'dates' end,
      'target_dates', coalesce(p_dates, '{}'::date[]), 'deleted_workout_count', workouts,
      'deleted_diet_count', meals, 'deleted_count', workouts + meals);
  else
    if p_kind = 'workout' then
      perform public.replace_workout_plans(p_user_id, p_items);
    else
      insert into public.user_meal_plans (user_id, target_date, meal_type, food_name, calories, is_completed)
        select p_user_id, m.target_date, m.meal_type, m.food_name, m.calories, false
        from jsonb_to_recordset(p_items) as m(target_date date, meal_type text, food_name text, calories integer);
      get diagnostics affected = row_count;
      if affected <> jsonb_array_length(p_items) then
        raise exception 'Incomplete meal plan insertion';
      end if;
    end if;
    result := jsonb_build_object('status', 'success', 'plan_type', p_kind,
      'replaced_dates', p_dates, 'updated_count', jsonb_array_length(p_items));
  end if;

  insert into public.ai_was_idempotency_keys (
    idempotency_key, user_id, operation, request_hash, plan_receipt, plan_order, plan_kind, plan_dates,
    status, status_code, response_body, completed_at
  ) values (
    p_key, p_user_id, case when deleting then 'plan_delete' else 'plan_write' end,
    p_hash, p_receipt, p_order, p_kind, p_dates, 'completed', 200, result, now()
  );
  return jsonb_build_object('status', 200, 'body', result);
end;
$$;

revoke all on function public.apply_chat_plan_command(uuid, text, text, text, bigint, text, date[], jsonb)
  from public, anon, authenticated;
grant execute on function public.apply_chat_plan_command(uuid, text, text, text, bigint, text, date[], jsonb)
  to service_role;

commit;
