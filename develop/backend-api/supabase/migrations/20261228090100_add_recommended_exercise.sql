begin;

create or replace function public.add_recommended_exercise(
  p_user_id uuid,
  p_target_date date,
  p_exercise_type text,
  p_exercise_name text,
  p_calories integer,
  p_target_sets integer,
  p_duration_minutes integer
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_plan public.user_exercise_plans%rowtype;
  v_item public.exercise_items%rowtype;
  -- Match normalizeRecommendationName, including JS whitespace that survives NFKC.
  v_spaces constant text := U&'[[:space:]\1680\2028\2029\FEFF]+';
  v_name text := lower(btrim(regexp_replace(normalize(p_exercise_name, NFKC), v_spaces, ' ', 'g')));
begin
  if p_user_id is null or p_target_date is null or nullif(btrim(p_exercise_type), '') is null
     or nullif(v_name, '') is null or p_calories is null then
    raise exception 'Invalid recommended exercise' using errcode = '22023';
  end if;

  -- Use the same user/date key as replace_workout_plans, before checking for a parent.
  perform pg_advisory_xact_lock(hashtext('workout:' || p_user_id::text), p_target_date - date '2000-01-01');

  -- Preserve maybeSingle() semantics when more than one parent matches.
  v_plan := (
    select p from public.user_exercise_plans as p
    where p.user_id = p_user_id and p.target_date = p_target_date and p.exercise_type = p_exercise_type
    for update
  );

  if v_plan.exercise_id is null then
    insert into public.user_exercise_plans (user_id, exercise_type, total_calories, status, target_date)
    values (p_user_id, p_exercise_type, p_calories, 0, p_target_date)
    returning * into strict v_plan;
  else
    select * into v_item
    from public.exercise_items as i
    where i.exercise_id = v_plan.exercise_id
      and lower(btrim(regexp_replace(normalize(i.exercise_name, NFKC), v_spaces, ' ', 'g'))) = v_name
    order by i.item_id
    limit 1;

    if found then
      return jsonb_build_object('already_exists', true, 'parent_plan', v_plan, 'item', v_item);
    end if;

    update public.user_exercise_plans
    set total_calories = coalesce(total_calories, 0) + p_calories
    where user_id = p_user_id and exercise_id = v_plan.exercise_id
    returning * into strict v_plan;
  end if;

  insert into public.exercise_items (
    exercise_id, exercise_name, calories, target_sets, duration_minutes, is_completed
  )
  values (v_plan.exercise_id, p_exercise_name, p_calories, p_target_sets, p_duration_minutes, false)
  returning * into strict v_item;

  return jsonb_build_object('already_exists', false, 'parent_plan', v_plan, 'item', v_item);
end;
$$;

revoke all on function public.add_recommended_exercise(uuid, date, text, text, integer, integer, integer)
  from public, anon, authenticated;
grant execute on function public.add_recommended_exercise(uuid, date, text, text, integer, integer, integer)
  to service_role;

commit;
