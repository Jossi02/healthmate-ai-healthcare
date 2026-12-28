begin;

create or replace function public.replace_workout_plans(p_user_id uuid, p_items jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_dates date[];
  v_day date;
  v_item jsonb;
  v_plan public.user_exercise_plans%rowtype;
  v_children jsonb;
  v_result jsonb := '[]'::jsonb;
begin
  if p_user_id is null or jsonb_typeof(p_items) is distinct from 'array' then
    raise exception 'A user and an array of workout plans are required' using errcode = '22023';
  end if;

  if exists (
    select 1 from jsonb_array_elements(p_items) as i
    where coalesce(i->>'day', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       or nullif(btrim(i->>'name'), '') is null
       or jsonb_typeof(i->'ex_list') is distinct from 'array'
  ) then
    raise exception 'Invalid workout plan' using errcode = '22023';
  end if;

  -- Lock even dates with no existing rows. A fixed order avoids deadlocks on overlapping batches.
  v_dates := array(
    select distinct (i->>'day')::date from jsonb_array_elements(p_items) as i order by 1
  );
  foreach v_day in array v_dates loop
    perform pg_advisory_xact_lock(hashtext('workout:' || p_user_id::text), v_day - date '2000-01-01');
  end loop;

  delete from public.exercise_items as child
  using public.user_exercise_plans as plan
  where child.exercise_id = plan.exercise_id
    and plan.user_id = p_user_id and plan.target_date = any(v_dates);

  delete from public.user_exercise_plans
  where user_id = p_user_id and target_date = any(v_dates);

  -- A BEFORE trigger can skip rows without raising an error.
  if exists (
    select 1 from public.user_exercise_plans
    where user_id = p_user_id and target_date = any(v_dates)
  ) then
    raise exception 'Incomplete workout plan deletion';
  end if;

  -- Several plans can share a day. Return one result per input, in input order.
  for v_item in select value from jsonb_array_elements(p_items) loop
    insert into public.user_exercise_plans (user_id, exercise_type, total_calories, status, target_date)
    values (
      p_user_id, v_item->>'name',
      (select coalesce(sum((e->>'calories')::numeric), 0) from jsonb_array_elements(v_item->'ex_list') as e),
      0, (v_item->>'day')::date
    )
    returning * into strict v_plan;

    with inserted as (
      insert into public.exercise_items (
        exercise_id, exercise_name, calories, target_sets, duration_minutes, is_completed
      )
      select v_plan.exercise_id, e.exercise_name, coalesce(e.calories, 0), e.sets, e.duration_minutes, false
      from jsonb_to_recordset(v_item->'ex_list') as e(
        exercise_name text, calories numeric, sets integer, duration_minutes integer
      )
      returning *
    )
    select coalesce(jsonb_agg(i order by i.item_id), '[]'::jsonb) into v_children from inserted as i;

    if jsonb_array_length(v_children) <> jsonb_array_length(v_item->'ex_list') then
      raise exception 'Incomplete exercise item insertion';
    end if;

    v_result := v_result || jsonb_build_object('plan', v_plan, 'exercise_items', v_children);
  end loop;

  return v_result;
end;
$$;

revoke all on function public.replace_workout_plans(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.replace_workout_plans(uuid, jsonb) to service_role;

commit;
