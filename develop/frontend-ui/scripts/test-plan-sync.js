import assert from "node:assert/strict";
import test from "node:test";
import { watchPlanWrites } from "../app/chat/planSync.ts";

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

test("a readable calendar does not clear an unconfirmed write", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let applied = false;
  const refresh = t.mock.fn(async () => true);
  const finished = [];
  watchPlanWrites(async () => applied, refresh, (ok) => finished.push(ok));
  for (const delay of [2500, 7500, 20000]) {
    t.mock.timers.tick(delay);
    await nextTurn();
  }
  assert.equal(refresh.mock.callCount(), 0);
  assert.deepEqual(finished, []);
  applied = true;
  t.mock.timers.tick(35000);
  await nextTurn();
  assert.equal(refresh.mock.callCount(), 1);
  assert.deepEqual(finished, [true]);
});

test("independent lookups can be cancelled or time out without reporting success", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const finished = [];
  const refresh = t.mock.fn(async () => true);
  const stop = watchPlanWrites(async () => true, refresh, () => finished.push("cancelled"));
  watchPlanWrites(async () => { throw new Error("unavailable"); }, refresh, (ok) => finished.push(ok));
  t.mock.timers.tick(2500);
  stop();
  await nextTurn();
  for (const delay of [7500, 20000, 35000, 60000]) {
    t.mock.timers.tick(delay);
    await nextTurn();
  }
  assert.equal(refresh.mock.callCount(), 0);
  assert.deepEqual(finished, [false]);
});
