// Standalone PostgreSQL regression test. Run with @electric-sql/pglite on NODE_PATH.
// The remote baseline has no table DDL. Use only an in-memory database with synthetic rows.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const { replaceWorkoutPlans } = require('../src/services/planMutationService');

const user = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const day = '2026-04-16';
const batch = [
  { day: '2026-04-17', name: 'rest', ex_list: [] },
  { day, name: 'upper_body', detail: 'strength', ex_list: [
    { exercise_name: 'Ｂａｎｄ　ＲＯＷ', sets: 3, calories: 40 },
    { exercise_name: 'press', duration_minutes: 10, calories: 20 },
  ] },
  { day, name: 'cardio', ex_list: [{ exercise_name: 'walk' }] },
];

async function setup(db) {
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    alter default privileges in schema public grant execute on functions to anon, authenticated;
    create table public.user_exercise_plans (
      exercise_id bigint generated always as identity primary key,
      user_id uuid not null, exercise_type text not null, target_date date not null,
      total_calories integer, status integer not null, created_at timestamptz default now()
    );
    create table public.exercise_items (
      item_id bigint generated always as identity primary key,
      exercise_id bigint not null references public.user_exercise_plans,
      exercise_name text not null, calories integer, is_completed boolean not null
    );
    create table public.user_meal_plans (
      user_id uuid not null, target_date date not null, food_name text not null,
      meal_type text not null, calories integer, is_completed boolean not null
    );
    grant select, insert, update, delete on public.user_exercise_plans, public.exercise_items,
      public.user_meal_plans to service_role;
    create function fail_write() returns trigger language plpgsql as $$
    begin
      if current_setting('test.fail_at', true) = tg_table_name || '.' || tg_op then
        raise exception 'injected %.%', tg_table_name, tg_op;
      end if;
      return null;
    end;
    $$;
    create trigger plan_failure after insert or update or delete on public.user_exercise_plans
      for each row execute function fail_write();
    create trigger item_failure after insert or delete on public.exercise_items
      for each row execute function fail_write();
    create function skip_write() returns trigger language plpgsql as $$ begin return null; end; $$;
    create trigger skip_parent before delete on public.user_exercise_plans
      for each row when (current_setting('test.fail_at', true) = 'skip_delete') execute function skip_write();
    create trigger skip_child before insert on public.exercise_items
      for each row when (current_setting('test.fail_at', true) = 'skip_insert') execute function skip_write();
  `);
  for (const file of [
    '20260412072732_add_exercise_item_metrics.sql',
    '20260531090000_add_ai_was_idempotency_keys.sql',
    '20261228090000_replace_workout_plans.sql',
    '20261228090100_add_recommended_exercise.sql',
    '20261228090200_order_chat_plan_commands.sql',
  ]) {
    await db.exec(fs.readFileSync(path.join(__dirname, '../supabase/migrations', file), 'utf8'));
  }
  await db.exec('grant select, insert on public.ai_was_idempotency_keys to service_role');
}

async function test(db) {
  const rows = async (sql, args) => (await db.query(sql, args)).rows;
  const snapshot = async () => (await rows(`
    select (select jsonb_agg(p order by exercise_id) from public.user_exercise_plans p) as plans,
           (select jsonb_agg(i order by item_id) from public.exercise_items i) as items
  `))[0];
  const client = {
    async rpc(name, { p_user_id, p_items }) {
      assert.equal(name, 'replace_workout_plans');
      const [row] = await rows(
        'select public.replace_workout_plans(p_user_id => $1, p_items => $2) as data',
        [p_user_id, JSON.stringify(p_items)]
      );
      return row;
    },
  };
  const replace = () => replaceWorkoutPlans(client, user, batch);
  const add = async (name, type = 'upper_body', date = day, owner = user) => {
    const [row] = await rows(`
      select public.add_recommended_exercise(
        p_user_id => $1, p_target_date => $2, p_exercise_type => $3, p_exercise_name => $4,
        p_calories => 15, p_target_sets => null, p_duration_minutes => 5
      ) as data`, [owner, date, type, name]);
    return row.data;
  };
  const failAt = async (stage, action, message = `injected ${stage}`) => {
    const before = await snapshot();
    await rows("select set_config('test.fail_at', $1, false)", [stage]);
    await assert.rejects(action, { message });
    await db.exec('reset test.fail_at');
    assert.deepEqual(await snapshot(), before, stage);
  };

  for (const role of ['anon', 'authenticated']) {
    await db.exec(`set role ${role}`);
    await assert.rejects(replace, { code: '42501', message: 'permission denied for function replace_workout_plans' });
    await assert.rejects(() => add('walk'), { code: '42501', message: 'permission denied for function add_recommended_exercise' });
  }
  await db.exec('set role service_role');
  await add('old', 'upper_body', day, other);
  await add('old', 'upper_body', '2026-04-18');
  const keep = await snapshot();
  assert.deepEqual(keep.plans.map((p) => [p.user_id, p.target_date]), [[other, day], [user, '2026-04-18']]);
  assert.equal((await add('old')).already_exists, false);
  await add('second old', 'cardio');

  for (const stage of ['exercise_items.DELETE', 'user_exercise_plans.DELETE',
    'user_exercise_plans.INSERT', 'exercise_items.INSERT']) {
    await failAt(stage, replace);
  }
  await failAt('skip_delete', replace, 'Incomplete workout plan deletion');
  await failAt('skip_insert', replace, 'Incomplete exercise item insertion');
  await failAt('user_exercise_plans.INSERT', () => add('new', 'stretching'));
  await failAt('user_exercise_plans.UPDATE', () => add('new'));
  await failAt('exercise_items.INSERT', () => add('new'));
  await failAt('exercise_items.INSERT', () => add('new', 'stretching'));

  // PGlite has a single session. Inspect the actual transaction locks, including the empty day.
  const locks = () => rows(`select classid, objid from pg_locks
    where locktype = 'advisory' and mode = 'ExclusiveLock' and granted order by objid`);
  await db.exec('begin');
  const created = await replace();
  const replaceLocks = await locks();
  assert.equal(replaceLocks.length, 2);
  await db.exec('commit');
  assert.deepEqual(await locks(), []);
  assert.deepEqual(created.map((r) => r.plan.exercise_type), ['rest', 'upper_body', 'cardio']);
  assert.deepEqual(created.map((r) => r.plan.total_calories), [0, 60, 0]);
  assert.deepEqual(created[0].exercise_items, []);
  assert.equal(created[1].detail, 'strength');
  assert.equal(created[1].exercise_items[0].target_sets, 3);
  assert.equal(created[1].exercise_items[1].duration_minutes, 10);
  for (const { plan, exercise_items } of created) {
    assert.equal(plan.user_id, user);
    assert.equal(plan.status, 0);
    for (const item of exercise_items) {
      assert.equal(item.exercise_id, plan.exercise_id);
      assert.equal(item.is_completed, false);
    }
  }
  const swapped = await snapshot();
  assert.deepEqual(swapped.plans, [...keep.plans, ...created.map((r) => r.plan)]);
  assert.deepEqual(swapped.items, [...keep.items, ...created.flatMap((r) => r.exercise_items)]);

  await db.exec('begin');
  const duplicate = await add('  Band  \t row ');
  assert.deepEqual(await locks(), [replaceLocks[0]]);
  await db.exec('commit');
  assert.equal(duplicate.already_exists, true);
  assert.deepEqual(duplicate.item, created[1].exercise_items[0]);
  assert.deepEqual(duplicate.parent_plan, created[1].plan);
  assert.deepEqual(await snapshot(), swapped);
  const added = await add('new');
  assert.equal(added.already_exists, false);
  assert.equal(added.parent_plan.exercise_id, created[1].plan.exercise_id);
  assert.equal(added.parent_plan.total_calories, 75);
  assert.equal(added.item.duration_minutes, 5);
  assert.equal(added.item.exercise_id, added.parent_plan.exercise_id);
  assert.equal((await add('NEW')).already_exists, true);
  assert.equal((await add('new', 'stretching')).parent_plan.total_calories, 15);
  assert.equal((await snapshot()).items.length, swapped.items.length + 2);

  const before = await snapshot();
  await assert.rejects(
    () => replaceWorkoutPlans(client, user, [...batch, { day, name: 'bad', ex_list: null }]),
    { code: '22023' }
  );
  assert.deepEqual(await snapshot(), before);
  await replaceWorkoutPlans(client, user, [batch[1], batch[1]]);
  const ambiguous = await snapshot();
  await assert.rejects(() => add('new'), { code: '21000' });
  assert.deepEqual(await snapshot(), ambiguous);
}

async function testOrderedCommands(db) {
  const date = '2027-02-01';
  const next = '2027-02-02';
  const workout = (name, day = date) => ({ day, name, ex_list: [{ exercise_name: name }] });
  const submit = async (key, order, items, dates = [date], kind = 'workout', owner = user) => {
    const { rows } = await db.query(
      'select public.apply_chat_plan_command($1,$2,$3,$4,$5,$6,$7::date[],$8::jsonb) as result',
      [owner, key, JSON.stringify([kind, items, dates]), 'receipt-' + key, order, kind,
        dates && '{' + dates.join(',') + '}', items && JSON.stringify(items)]
    );
    return rows[0].result;
  };
  const plans = async () => (await db.query(
    'select exercise_id, exercise_type from public.user_exercise_plans where user_id = $1 and target_date >= $2',
    [user, date]
  )).rows;
  const save = (order) => submit('B', order, [workout('NewSwim')]);
  for (const role of ['anon', 'authenticated']) {
    await db.exec('set role ' + role);
    await assert.rejects(() => save(2), { code: '42501' });
  }
  await db.exec('set role service_role');
  const saved = await save(2);
  assert.equal(saved.status, 200);
  const latest = await plans();
  assert.deepEqual(latest.map((p) => p.exercise_type), ['NewSwim']);
  assert.equal((await submit('A', 1, [workout('OldWalk')])).status, 412);
  assert.equal((await submit('A', 6, [workout('OldWalk')])).status, 412);
  assert.equal((await submit('B', 3, [workout('changed')])).status, 409);
  assert.equal((await submit('batch', 1, [workout('old'), workout('old', next)], [date, next])).status, 412);
  assert.deepEqual(await save(4), saved);
  assert.deepEqual(await plans(), latest);
  await assert.rejects(() => submit('wrong-date', 4, [workout('old')], [next]), { code: '22023' });

  await db.exec("set test.fail_at = 'exercise_items.INSERT'");
  await assert.rejects(() => submit('C', 3, [workout('fail')]), /injected/);
  await db.exec('reset test.fail_at');
  assert.deepEqual(await plans(), latest);
  await db.exec("set test.fail_at = 'skip_delete'");
  await assert.rejects(() => submit('skip', 3, null), /Incomplete workout plan deletion/);
  await db.exec('reset test.fail_at');
  assert.deepEqual(await plans(), latest);
  assert.deepEqual((await db.query(
    'select idempotency_key from public.ai_was_idempotency_keys where status_code = 200'
  )).rows,
    [{ idempotency_key: 'B' }]);

  assert.equal((await submit('other', 1, [workout('run')], [date], 'workout', other)).status, 200);
  assert.equal((await submit('next', 1, [workout('run', next)], [next])).status, 200);
  const meal = { target_date: date, meal_type: 'lunch', food_name: 'rice', calories: 300 };
  assert.equal((await submit('meal', 1, [meal], [date], 'diet')).status, 200);
  const removed = await submit('remove', 3, null);
  assert.equal(removed.body.deleted_count, 1);
  assert.equal((await submit('delay', 2, [workout('stale')])).status, 412);
  assert.deepEqual(await save(5), saved);
  assert.deepEqual((await plans()).map((p) => p.exercise_type), ['run']);
  assert.equal((await submit('old-delete', 2, null, null, 'all')).status, 412);
  const cleared = await submit('clear', 4, null, null, 'all');
  assert.equal(cleared.body.deleted_diet_count, 1);
  assert.deepEqual(await plans(), []);
  assert.equal((await submit('revive', 3, [meal], [date], 'diet')).status, 412);
  assert.equal((await submit('fresh', 5, [workout('new')])).status, 200);
  assert.equal((await db.query('select * from public.user_exercise_plans where user_id=$1 and target_date=$2',
    [other, date])).rows.length, 1);
}

async function main() {
  const db = new PGlite();
  try {
    await setup(db);
    await test(db);
    await testOrderedCommands(db);
    console.log('[chat-plan] replay, receipts, order, rollback and delete barriers passed');
    console.log('[workout-rpcs] permissions, rollback, locks, replacement and recommendations passed');
  } finally {
    await db.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
