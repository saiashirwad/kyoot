import assert from "node:assert/strict";
import { test } from "node:test";
import { Kyoot } from "../src/index.ts";
import * as Fail from "../src/effects/fail.ts";
import * as Async from "../src/async/index.ts";
import * as Clock from "../src/async/clock.ts";
import * as Fiber from "../src/async/fiber.ts";
import * as Sim from "../src/sim/index.ts";

const boilEgg = (minute: number) =>
  Kyoot.gen(function* () {
    yield* Clock.sleep(1 * minute);
    yield* Clock.sleep(6 * minute);
    return "egg ready";
  });

test("Clock.virtual: sleeps finish at once and add up", () => {
  assert.deepEqual(Kyoot.runSync(boilEgg(60_000).pipe(Clock.virtual)), ["egg ready", 420_000]);
});

test("Clock.virtual: time is per run, not shared", () => {
  const prog = Clock.sleep(1_000).map(() => "x");
  assert.deepEqual(Kyoot.runSync(prog.pipe(Clock.virtual)), ["x", 1_000]);
  assert.deepEqual(Kyoot.runSync(prog.pipe(Clock.virtual)), ["x", 1_000]);
});

test("runPromise answers Clock.sleep with real time", async () => {
  const t0 = Date.now();
  assert.equal(await Async.runPromise(boilEgg(5)), "egg ready");
  assert.ok(Date.now() - t0 >= 30 && Date.now() - t0 < 1_000);
});

test("a nearer virtual clock wins over runPromise's real clock", async () => {
  const r = await Async.runPromise(boilEgg(10_000).pipe(Clock.virtual));
  assert.deepEqual(r, ["egg ready", 70_000]);
});

test("interrupt cancels a forked fiber's sleep", async () => {
  const r = await Async.runPromise(
    Kyoot.gen(function* () {
      const fiber = yield* Fiber.fork(Clock.sleep(10_000));
      yield* Fiber.interrupt(fiber);
      return yield* Fiber.wait(fiber);
    }),
  );
  assert.equal(r.ok, false);
});

const nap = (ms: number) => Clock.sleep(ms).map(() => "done" as const);

test("timeout under Sim: fires without real waiting", () => {
  const r = Sim.run(Fiber.timeout(1_000_000, nap(2_000_000)).pipe(Fail.run), { seed: 0 });
  assert.equal(r.now, 1_000_000);
  assert.ok(
    r.exit.ok &&
      !r.exit.value.ok &&
      r.exit.value.cause._tag === "Fail" &&
      r.exit.value.cause.error instanceof Fiber.Timeout,
  );
});

test("timeout under Sim: the fast path wins", () => {
  const r = Sim.run(Fiber.timeout(1_000, nap(10)), { seed: 0 });
  assert.equal(r.now, 10);
  assert.deepEqual(r.exit, { ok: true, value: "done" });
});

test("timeout's sleep goes through the provided clock, so intercepts see it", () => {
  const seen: number[] = [];
  const spy = Clock.intercept({ sleep: (ms, next) => (seen.push(ms), next(ms)) });
  const r = Sim.run(Fiber.timeout(40, nap(10_000)).pipe(spy, Fail.run), { seed: 0 });
  assert.deepEqual(
    seen.sort((a, b) => a - b),
    [40, 10_000],
  );
  assert.ok(r.exit.ok && !r.exit.value.ok);
});
