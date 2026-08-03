import assert from "node:assert/strict";
import { test } from "node:test";
import { Clock, effect, Fail, Fiber, Kyoot, type Row } from "../src/index.ts";
import * as Sim from "../src/sim/index.ts";

const LookupId = Symbol("users/lookup");
const Lookup = effect<string, number>()(LookupId, "users/lookup");
const program = Kyoot.gen(function* () {
  const slow = yield* Fiber.fork(Lookup("slow"), { name: "slow" });
  const fast = yield* Fiber.timeout(1_000, Lookup("fast")).pipe(Fail.run);
  yield* Clock.sleep(5);
  const late = yield* Fiber.timeout(1, Fiber.join(slow)).pipe(Fail.run);
  return [fast.ok && fast.value, !late.ok && late.cause._tag === "Fail" && late.cause.error._tag];
});

test("drivers: the same program runs under Sim.run", () => {
  const simLookup = Lookup.handle((name) =>
    name === "slow" ? Clock.sleep(60_000).map(() => 1) : Kyoot.succeed(2),
  );
  const simulated = Sim.run(program.pipe(simLookup), { seed: 0 });
  assert.deepEqual(simulated.exit, { ok: true, value: [2, "Timeout"] });
  assert.equal(simulated.now, 6);
});

test("handlers cross forks automatically, including nested forks", () => {
  const NameId = Symbol("name");
  const Name = effect<void, string>()(NameId, "name");
  const child = Name().map((n) => `child sees ${n}`);
  const tree = Kyoot.gen(function* () {
    const f = yield* Fiber.fork(Fiber.fork(child).flatMap(Fiber.join));
    return [yield* Name(), yield* Fiber.join(f)];
  });
  const named = <A, S extends Row>(k: Kyoot<A, S>) =>
    k.pipe(Name.handle(() => Kyoot.succeed("kyoot")));
  const r = Sim.run(tree.pipe(named), { seed: 0 });
  assert.ok(r.exit.ok);
  assert.deepEqual(r.exit.value, ["kyoot", "child sees kyoot"]);
});

test("sim: ordinary handlers answer any declared key across forks", () => {
  const GetId = Symbol("db/get");
  const Get = effect<string, number>()(GetId, "db/get");
  const ModelId = Symbol("ai/model");
  const Model = effect<string, string>()(ModelId, "ai/model");
  const both = Kyoot.gen(function* () {
    const reply = yield* Fiber.fork(Model("hi"));
    return [yield* Get("a"), (yield* Fiber.join(reply)).length];
  });
  const r = Sim.run(
    both.pipe(
      Get.handle((k) => Kyoot.succeed(k.length)),
      Model.handle(() => Clock.sleep(1_200).map(() => "hello")),
    ),
    { seed: 1 },
  );
  assert.deepEqual(r.exit, { ok: true, value: [1, 5] });
  assert.equal(r.now, 1_200);
});

test("sim: an unhandled custom effect is a defect mentioning no handler", () => {
  const MysteryId = Symbol("mystery");
  const Mystery = effect<void, number>()(MysteryId, "mystery");
  const r = Sim.run(Mystery() as Kyoot<number>, { seed: 0 });
  assert.ok(!r.exit.ok && r.exit.cause._tag === "Defect");
  assert.match(
    String((r.exit.cause as { defect: Error }).defect.message),
    /no handler for effect 'mystery'/,
  );
});

test("sim: yieldNow lets another fiber run", () => {
  const seen: string[] = [];
  const step = (name: string) =>
    Kyoot.gen(function* () {
      for (let i = 0; i < 3; i++) {
        seen.push(`${name}${i}`);
        yield* Fiber.yieldNow;
      }
    });
  const program = Fiber.all([step("a"), step("b")]);
  const r = Sim.run(program, { seed: 1 });
  assert.ok(r.exit.ok);
  assert.equal(seen.length, 6);
  assert.deepEqual(
    seen.filter((s) => s.startsWith("a")),
    ["a0", "a1", "a2"],
  );
  assert.deepEqual(
    seen.filter((s) => s.startsWith("b")),
    ["b0", "b1", "b2"],
  );
  // Yielding hands the fiber over: the two sequences interleave.
  assert.ok(seen.some((s, i) => i > 0 && s[0] !== seen[i - 1]![0]));
});

test("sim: interrupt waits for the target's finalizers, which may sleep", () => {
  const events: string[] = [];
  const program = Kyoot.gen(function* () {
    const f = yield* Fiber.fork(
      Clock.sleep(60_000).pipe(Kyoot.ensuring(Clock.sleep(5).map(() => events.push("cleaned")))),
    );
    yield* Clock.sleep(1);
    yield* Fiber.interrupt(f);
    events.push("interrupted");
    return yield* Fiber.wait(f);
  });
  const r = Sim.run(program, { seed: 0 });
  assert.ok(r.exit.ok);
  assert.ok(!r.exit.value.ok && r.exit.value.cause._tag === "Interrupted");
  assert.deepEqual(events, ["cleaned", "interrupted"]);
  assert.equal(r.now, 6);
});
