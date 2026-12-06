import assert from "node:assert/strict";
import { test } from "node:test";
import { effect, ensuring, Kyoot, type Op } from "../src/index.ts";
import * as Fail from "../src/effects/fail.ts";
import * as Random from "../src/effects/random.ts";
import { Async, Clock, type Fiber } from "../src/async/index.ts";
import * as Sim from "../src/sim/index.ts";
import * as Tickets from "../examples/sim/tickets.ts";
import * as Payments from "../examples/sim/payments.ts";
import * as Rare from "../examples/sim/rare.ts";

const Note = effect<string, void>()("io/note");
const notes = () => {
  const seen: string[] = [];
  return { seen, "io/note": (s: string) => void seen.push(s) };
};

const worker = (name: string, n: number) =>
  Kyoot.gen(function* () {
    for (let i = 0; i < n; i++) yield* Note(`${name}${i}`);
    return name;
  });

const three = Async.all([worker("a", 3), worker("b", 3), worker("c", 3)]);

test("sim: the same seed gives the same trace", () => {
  for (const seed of [0, 1, 7, 12345]) {
    const a = Sim.run(three, { seed, world: notes });
    const b = Sim.run(three, { seed, world: notes });
    assert.equal(Sim.format(a.trace), Sim.format(b.trace));
    assert.deepEqual(a.world.seen, b.world.seen);
    assert.deepEqual(a.exit, { ok: true, value: ["a", "b", "c"] });
  }
});

test("sim: different seeds explore different interleavings", () => {
  const orders = new Set<string>();
  for (let seed = 0; seed < 50; seed++) {
    orders.add(Sim.run(three, { seed, world: notes }).world.seen.join(" "));
  }
  assert.ok(orders.size > 20, `only ${orders.size} distinct orders`);
});

test("sim: each fiber's own effects stay in program order", () => {
  for (let seed = 0; seed < 20; seed++) {
    const seen = Sim.run(three, { seed, world: notes }).world.seen;
    for (const name of ["a", "b", "c"]) {
      assert.deepEqual(
        seen.filter((s) => s.startsWith(name)),
        [0, 1, 2].map((i) => `${name}${i}`),
      );
    }
  }
});

test("sim: two fibers joining each other are reported as a deadlock", () => {
  const program = Kyoot.gen(function* () {
    const fibers: Fiber<unknown, unknown>[] = [];
    const waitFor = (i: number) =>
      Kyoot.gen(function* () {
        yield* Clock.sleep(1);
        return yield* Async.join(fibers[i]!);
      });
    fibers.push(yield* Async.fork(waitFor(1), { name: "left" }));
    fibers.push(yield* Async.fork(waitFor(0), { name: "right" }));
    return yield* Async.join(fibers[0]!);
  });
  const r = Sim.run(program, { seed: 3 });
  assert.equal(r.exit.ok, false);
  assert.ok(!r.exit.ok && r.exit.cause._tag === "Deadlock");
  assert.match(
    Sim.showExit(r.exit),
    /main waits for left; left waits for right; right waits for left/,
  );
});

test("sim: a livelock stops at maxSteps", () => {
  const spin = Kyoot.gen(function* () {
    while (true) yield* Async.yieldNow;
  });
  const r = Sim.run(spin, { seed: 0, maxSteps: 50 });
  assert.deepEqual(r.exit, { ok: false, cause: { _tag: "StepLimit", steps: 51 } });
});

test("sim: virtual time jumps to the next sleeper and now reads it", () => {
  const program = Kyoot.gen(function* () {
    const slow = yield* Async.fork(Clock.sleep(3_600_000).map(() => "slow"));
    const fast = yield* Async.fork(Clock.sleep(1_000).flatMap(() => Clock.now));
    return [yield* Async.join(fast), yield* Async.join(slow), yield* Clock.now];
  });
  const r = Sim.run(program, { seed: 1 });
  assert.deepEqual(r.exit, { ok: true, value: [1_000, "slow", 3_600_000] });
  assert.equal(r.now, 3_600_000);
});

test("sim: interrupt runs finalizers, including effects inside them, then join reports it", () => {
  const program = Kyoot.gen(function* () {
    const child = yield* Async.fork(
      Kyoot.gen(function* () {
        try {
          yield* Note("started");
          yield* Clock.sleep(60_000);
          yield* Note("never");
        } finally {
          yield* Clock.sleep(5);
          yield* Note("cleaned up");
        }
      }),
    );
    yield* Clock.sleep(1_000);
    yield* Async.interrupt(child);
    yield* Note("after interrupt");
    return yield* Async.wait(child);
  });
  for (let seed = 0; seed < 10; seed++) {
    const r = Sim.run(program, { seed, world: notes });
    assert.deepEqual(r.world.seen, ["started", "cleaned up", "after interrupt"]);
    assert.deepEqual(r.exit, { ok: true, value: { ok: false, cause: { _tag: "Interrupted" } } });
    assert.equal(r.now, 1_005);
  }
});

test("sim: when a fiber ends, its unfinished children are interrupted before it counts as done", () => {
  const guarded = (name: string) =>
    Kyoot.gen(function* () {
      try {
        yield* Note(`${name} up`);
        yield* Clock.sleep(10_000);
      } finally {
        yield* Note(`${name} cleanup`);
      }
    });
  const child = Kyoot.gen(function* () {
    yield* Async.fork(Async.fork(guarded("grandchild")).flatMap(() => Clock.sleep(10_000)));
    yield* Async.fork(guarded("sibling"));
    yield* Clock.sleep(1);
    return "child done";
  });
  const program = Kyoot.gen(function* () {
    const c = yield* Async.fork(child);
    const value = yield* Async.join(c);
    yield* Note(`joined: ${value}`);
    return value;
  });
  for (let seed = 0; seed < 10; seed++) {
    const r = Sim.run(program, { seed, world: notes });
    assert.deepEqual(r.exit, { ok: true, value: "child done" });
    assert.deepEqual([...r.world.seen].sort(), [
      "grandchild cleanup",
      "grandchild up",
      "joined: child done",
      "sibling cleanup",
      "sibling up",
    ]);
    assert.equal(r.world.seen.at(-1), "joined: child done");
    assert.equal(r.now, 1);
  }
});

test("sim: main ending interrupts everything it left running", () => {
  const program = Kyoot.gen(function* () {
    yield* Async.fork(ensuring(Clock.sleep(1_000_000), Note("background stopped")));
    return "main";
  });
  const r = Sim.run(program, { seed: 0, world: notes });
  assert.deepEqual(r.exit, { ok: true, value: "main" });
  assert.deepEqual(r.world.seen, ["background stopped"]);
  assert.equal(r.now, 0);
});

class Boom {
  readonly _tag = "Boom";
}

test("sim: join re-fails a child's failure and re-throws its defect", () => {
  const failing = Async.fork(Fail.fail(new Boom())).flatMap(Async.join);
  const failed = Sim.run(failing, { seed: 0 });
  assert.ok(!failed.exit.ok && failed.exit.cause._tag === "Fail");
  assert.ok(
    !failed.exit.ok && failed.exit.cause._tag === "Fail" && failed.exit.cause.error instanceof Boom,
  );

  const oops = new Error("oops");
  const throwing = Kyoot.gen(function* () {
    const f = yield* Async.fork(
      Kyoot.gen(function* () {
        yield* Async.yieldNow;
        throw oops;
      }),
    );
    return yield* Async.join(f);
  });
  assert.deepEqual(Sim.run(throwing, { seed: 0 }).exit, {
    ok: false,
    cause: { _tag: "Defect", defect: oops },
  });
});

test("sim: timeout fails after the deadline in virtual time and interrupts the work", () => {
  const slow = ensuring(
    Clock.sleep(3_600_000).map(() => "late"),
    Note("work stopped"),
  );
  const r = Sim.run(Fail.run(Async.timeout(5_000, slow)), { seed: 0, world: notes });
  assert.ok(r.exit.ok && !r.exit.value.ok && r.exit.value.cause._tag === "Fail");
  assert.ok(
    r.exit.ok &&
      !r.exit.value.ok &&
      r.exit.value.cause._tag === "Fail" &&
      r.exit.value.cause.error instanceof Async.Timeout,
  );
  assert.deepEqual(r.world.seen, ["work stopped"]);
  assert.equal(r.now, 5_000);

  const quick = Sim.run(
    Async.timeout(
      5_000,
      Clock.sleep(100).map(() => "fast"),
    ),
    { seed: 0 },
  );
  assert.deepEqual(quick.exit, { ok: true, value: "fast" });
  assert.equal(quick.now, 100);
});

test("sim: world responders can delay, throw, and draw seeded randomness", () => {
  const Flaky = effect<void, number>()("io/flaky");
  const program = Kyoot.gen(function* () {
    try {
      return yield* Flaky();
    } catch (e) {
      return (e as Error).message;
    }
  });
  const world = () => ({
    "io/flaky": (_: void, io: Sim.WorldContext) => {
      if (io.random() < 0.5) throw new Error("connection reset");
      return Sim.delay(250, 42);
    },
  });
  const results = new Set<unknown>();
  for (let seed = 0; seed < 20; seed++) {
    const r = Sim.run(program, { seed, world });
    assert.ok(r.exit.ok);
    results.add(r.exit.value);
    if (r.exit.value === 42) assert.equal(r.now, 250);
  }
  assert.deepEqual([...results].sort(), [42, "connection reset"]);
});

test("sim: the existing random effect is answered from the seed", () => {
  const roll = Random.int(1_000_000);
  const a = Sim.run(roll, { seed: 5 });
  assert.deepEqual(Sim.run(roll, { seed: 5 }).exit, a.exit);
  assert.notDeepEqual(Sim.run(roll, { seed: 6 }).exit, a.exit);
});

test("sim: an effect no one answers is raised in the fiber that performed it", () => {
  const Mystery = effect<void, number>()("mystery");
  const r = Sim.run(Async.fork(Mystery() as Kyoot<number>).flatMap(Async.wait), { seed: 0 });
  assert.ok(r.exit.ok && !r.exit.value.ok && r.exit.value.cause._tag === "Defect");
});

test("demo: explore finds the ticket oversell, replays it, and passes the fix", () => {
  assert.deepEqual(Sim.run(Tickets.oneAfterTheOther, { seed: 0, world: Tickets.world }).exit, {
    ok: true,
    value: ["alice: got a ticket", "bob: sold out"],
  });
  const found = Sim.explore(Tickets.atTheSameTime, {
    seeds: 1000,
    world: Tickets.world,
    check: Tickets.noOversell,
  });
  assert.equal(found.ok, false);
  if (found.ok) return;
  assert.match(found.reason, /sold 1 ticket to 2 fans/);
  const replay = Sim.run(Tickets.atTheSameTime, { seed: found.seed, world: Tickets.world });
  assert.equal(Sim.format(replay.trace), Sim.format(found.result.trace));
  const fixed = Sim.explore(Tickets.atTheSameTimeSafely, {
    seeds: 1000,
    world: Tickets.world,
    check: Tickets.noOversell,
  });
  assert.deepEqual(fixed, { ok: true, runs: 1000 });
});

test("demo: virtual time finds the double charge behind a timeout and retry", () => {
  const options = { seeds: 500, world: Payments.gateway, check: Payments.chargedOnce };
  const found = Sim.explore(Payments.naive, options);
  assert.equal(found.ok, false);
  assert.ok(!found.ok && found.result.now >= 10_000);
  assert.deepEqual(Sim.explore(Payments.safe, options), { ok: true, runs: 500 });
});

const strategies = [
  Sim.random(),
  Sim.pct({ depth: 3, steps: 20 }),
  Sim.bounded({ preemptions: 2, steps: 20 }),
];

test("sim: every strategy is deterministic and records its choices", () => {
  for (const strategy of strategies) {
    for (const seed of [0, 5, 99]) {
      const a = Sim.run(three, { seed, world: notes, strategy });
      const b = Sim.run(three, { seed, world: notes, strategy });
      assert.deepEqual(a.choices, b.choices);
      assert.equal(Sim.format(a.trace), Sim.format(b.trace));
      assert.equal(a.choices.length, a.steps);
      assert.equal(a.strategy, strategy.name);
    }
  }
});

test("sim: replaying recorded choices reproduces the identical run", () => {
  for (const strategy of strategies) {
    for (const seed of [1, 2, 3]) {
      const a = Sim.run(three, { seed, world: notes, strategy });
      const b = Sim.run(three, { seed, world: notes, strategy: Sim.replay(a.choices) });
      assert.equal(Sim.format(b.trace), Sim.format(a.trace));
      assert.deepEqual(b.world.seen, a.world.seen);
      assert.deepEqual(b.choices, a.choices);
    }
  }
});

test("sim: replay tolerates edited choices", () => {
  const a = Sim.run(three, { seed: 4, world: notes });
  const b = Sim.run(three, { seed: 4, world: notes, strategy: Sim.replay(a.choices.slice(0, 3)) });
  assert.deepEqual(b.exit, { ok: true, value: ["a", "b", "c"] });
});

test("sim: bounded keeps one fiber running except at its preemption points", () => {
  const switches = (strategy: Sim.Strategy) => {
    const seen = Sim.run(three, { seed: 3, world: notes, strategy }).world.seen;
    return seen.filter((s, i) => i > 0 && s[0] !== seen[i - 1]![0]).length;
  };
  assert.ok(switches(Sim.bounded({ preemptions: 0 })) <= 2);
  assert.ok(switches(Sim.random()) > 3);
});

test("sim: PCT finds a rare stale-cache bug that random scheduling mostly misses", () => {
  const options = { seeds: 500, world: Rare.world, check: Rare.fresh };
  const found = Sim.explore(Rare.program, {
    ...options,
    strategy: Sim.pct({ depth: 2, steps: 200 }),
  });
  assert.ok(!found.ok);
  assert.equal(found.strategy, "pct(depth=2)");
  const again = Sim.run(Rare.program, {
    seed: found.seed,
    world: Rare.world,
    strategy: Sim.replay(found.result.choices),
  });
  assert.notEqual(Rare.fresh(again), true);
  assert.equal(Sim.format(again.trace), Sim.format(found.result.trace));

  const count = (strategy: Sim.Strategy) => {
    let n = 0;
    for (let seed = 0; seed < 500; seed++) {
      if (Rare.fresh(Sim.run(Rare.program, { seed, world: Rare.world, strategy })) !== true) n++;
    }
    return n;
  };
  const pct = count(Sim.pct({ depth: 2, steps: 200 }));
  const random = count(Sim.random());
  assert.ok(pct >= 2, `pct hit ${pct}`);
  assert.ok(random * 3 <= pct, `random ${random} vs pct ${pct}`);
});

// A lost update: two fibers read, then write read + 1. One preemption (between a read and its
// write) is the least that loses an increment; the extra fibers only add noise.
const Read = effect<void, number>()("io/counter.read");
const Write = effect<number, void>()("io/counter.write");
const counter = () => {
  let value = 0;
  return {
    get value() {
      return value;
    },
    "io/counter.read": () => value,
    "io/counter.write": (v: number) => void (value = v),
    "io/note": () => {},
  };
};
const increment = Kyoot.gen(function* () {
  for (let i = 0; i < 5; i++) yield* Note("noise");
  const v = yield* Read();
  yield* Write(v + 1);
});
const chatter = Kyoot.gen(function* () {
  for (let i = 0; i < 6; i++) yield* Note("noise");
});
const lost = Async.all([increment, increment, chatter]);
const lostCheck = (r: { world: ReturnType<typeof counter> }) => r.world.value === 2;

test("shrink: a failing run stays failing, is never longer, and reaches the minimal preemptions", () => {
  const options = { world: counter, check: lostCheck };
  for (const strategy of [Sim.random(), Sim.pct({ depth: 3, steps: 60 })]) {
    const found = Sim.explore(lost, { ...options, seeds: 500, strategy, shrink: false });
    assert.ok(!found.ok);
    assert.equal(found.shrunk, undefined);
    const shrunk = Sim.shrink(lost, found.result, options);
    assert.notEqual(lostCheck(shrunk.result), true);
    assert.ok(shrunk.after.steps <= shrunk.before.steps);
    assert.ok(shrunk.after.preemptions <= shrunk.before.preemptions);
    assert.equal(shrunk.after.preemptions, 1);
    assert.deepEqual(shrunk.before, {
      steps: found.result.steps,
      preemptions: found.result.preemptions,
    });
    const again = Sim.run(lost, {
      seed: found.seed,
      world: counter,
      strategy: Sim.replay(shrunk.result.choices),
    });
    assert.notEqual(lostCheck(again), true);
    assert.equal(Sim.format(again.trace), Sim.format(shrunk.result.trace));
  }
});

test("shrink: deterministic, and explore shrinks by default", () => {
  const options = { world: counter, check: lostCheck };
  const a = Sim.explore(lost, { ...options, seeds: 500 });
  const b = Sim.explore(lost, { ...options, seeds: 500 });
  assert.ok(!a.ok && !b.ok && a.shrunk !== undefined && b.shrunk !== undefined);
  assert.deepEqual(a.shrunk.result.choices, b.shrunk.result.choices);
  assert.equal(Sim.format(a.shrunk.result.trace), Sim.format(b.shrunk.result.trace));
  assert.equal(a.shrunk.runs, b.shrunk.runs);
  assert.equal(a.shrunk.after.preemptions, 1);
});

test("shrink: the ticket race shrinks to one preemption between the two fans", () => {
  const found = Sim.explore(Tickets.atTheSameTime, {
    seeds: 1000,
    world: Tickets.world,
    check: Tickets.noOversell,
  });
  assert.ok(!found.ok && found.shrunk !== undefined);
  assert.equal(found.shrunk.after.preemptions, 1);
  assert.ok(found.shrunk.after.steps <= found.result.steps);
  assert.notEqual(Tickets.noOversell(found.shrunk.result), true);
  const lines = Sim.format(found.shrunk.result.trace).split("\n");
  const reads = lines.filter((l) => l.includes("db/get"));
  assert.match(reads[0]!, /^alice/);
  assert.match(reads[1]!, /^bob/);
});

test("shrink: reaches a smaller schedule for the rare stale cache", () => {
  const found = Sim.explore(Rare.program, {
    seeds: 500,
    world: Rare.world,
    check: Rare.fresh,
    strategy: Sim.pct({ depth: 2, steps: 200 }),
  });
  assert.ok(!found.ok && found.shrunk !== undefined);
  assert.ok(found.shrunk.after.preemptions < found.shrunk.before.preemptions);
  assert.notEqual(Rare.fresh(found.shrunk.result), true);
});

test("shrink: a run that passes the check is returned unchanged", () => {
  const ok = Sim.run(lost, { seed: 0, world: counter });
  const shrunk = Sim.shrink(lost, ok, { world: counter, check: () => false as boolean });
  assert.equal(shrunk.after.steps, ok.steps);
});

test("format: a fiber's consecutive events share one name", () => {
  const trace = Sim.run(Async.all([worker("a", 2)]), { seed: 0, world: notes }).trace;
  assert.ok(
    Sim.format(trace, { collapse: false })
      .split("\n")
      .every((l) => /^\S/.test(l)),
  );
  assert.ok(
    Sim.format(trace)
      .split("\n")
      .some((l) => l.startsWith(" ")),
  );
});

// Sim.fail: a responder fails with the program's typed error, which the program can catch.
class NotFound {
  readonly _tag = "NotFound";
  readonly key: string;
  constructor(key: string) {
    this.key = key;
  }
}
const Lookup = effect<string, number, { fail: Op<NotFound, never> }>()("db/lookup");
const lookup = (key: string) =>
  Kyoot.gen(function* () {
    return yield* Lookup(key);
  });
const lookupWorld = () => ({
  "db/lookup": (key: string, ctx: Sim.WorldContext) =>
    key === "missing"
      ? Sim.fail(new NotFound(key))
      : key === "slow"
        ? Sim.delay(5, Sim.fail(new NotFound(key)))
        : key.length + ctx.now,
});

test("sim: a world responder can fail with a typed error", () => {
  const ok = Sim.run(lookup("abc"), { seed: 1, world: lookupWorld });
  assert.deepEqual(ok.exit, { ok: true, value: 3 });
  const failed = Sim.run(lookup("missing"), { seed: 1, world: lookupWorld });
  assert.deepEqual(failed.exit, {
    ok: false,
    cause: { _tag: "Fail", error: new NotFound("missing") },
  });
  assert.match(Sim.format(failed.trace), /db\/lookup "missing" ✗ fail NotFound\("missing"\)/);
  const slow = Sim.run(lookup("slow"), { seed: 1, world: lookupWorld });
  assert.equal(slow.now, 5);
  assert.ok(!slow.exit.ok);
});

test("sim: a typed world failure is catchable and reaches a joined fiber", () => {
  const program = Kyoot.gen(function* () {
    const fiber = yield* Async.fork(lookup("missing"));
    const exit = yield* Async.wait(fiber);
    const recovered = yield* lookup("missing").pipe(
      Fail.catchAll((e: NotFound) => Kyoot.succeed(e.key.length)),
    );
    return [exit, recovered] as const;
  });
  const r = Sim.run(program, { seed: 2, world: lookupWorld });
  assert.deepEqual(r.exit, {
    ok: true,
    value: [{ ok: false, cause: { _tag: "Fail", error: new NotFound("missing") } }, 7],
  });
});

// The determinism guard: ambient time, randomness and timers throw while a simulation runs.
const ambient = {
  "Date.now": () => Date.now(),
  "Math.random": () => Math.random(),
  setTimeout: () => setTimeout(() => {}, 1),
  "performance.now": () => performance.now(),
} as const;

for (const [name, use] of Object.entries(ambient)) {
  test(`sim guard: ${name} inside a simulated program is a defect`, () => {
    const program = Kyoot.gen(function* () {
      yield* Async.yieldNow;
      return use();
    });
    const r = Sim.run(program, { seed: 1 });
    assert.ok(!r.exit.ok && r.exit.cause._tag === "Defect");
    assert.match(
      String((r.exit.cause as { defect: Error }).defect.message),
      new RegExp(`${name.replace(".", "\\.")}\\(\\) inside Sim.run breaks determinism`),
    );
  });
}

test("sim guard: globals are restored after a run, also after a failure", () => {
  const before = [Date.now, Math.random, setTimeout, performance.now, setInterval];
  const same = () =>
    assert.deepEqual([Date.now, Math.random, setTimeout, performance.now, setInterval], before);
  Sim.run(Clock.sleep(1), { seed: 1 });
  same();
  Sim.run(
    Kyoot.gen(function* () {
      yield* Async.yieldNow;
      return Date.now();
    }),
    { seed: 1 },
  );
  same();
  assert.throws(
    () =>
      Sim.run(Clock.sleep(1), {
        seed: 1,
        world: () => {
          throw new Error("world broke");
        },
      } as never),
    /world broke/,
  );
  same();
  assert.throws(
    () =>
      Sim.run(Clock.sleep(1), {
        seed: 1,
        strategy: {
          name: "bad",
          chooser: () => () => {
            throw new Error("strategy broke");
          },
        },
      }),
    /strategy broke/,
  );
  same();
  assert.ok(Date.now() > 0);
});

test("sim guard: explore and shrink runs are guarded too", () => {
  const program = Async.all([
    Kyoot.gen(function* () {
      yield* Async.yieldNow;
      return Date.now();
    }),
  ]);
  const found = Sim.explore(program, { seeds: 3, check: (r) => r.exit.ok || "defect" });
  assert.ok(!found.ok);
  assert.ok(!found.result.exit.ok && found.result.exit.cause._tag === "Defect");
  assert.match(
    String((found.result.exit.cause.defect as Error).message),
    /Date\.now\(\) inside Sim\.run breaks determinism/,
  );
  assert.ok(typeof Date.now() === "number" && Date.now() > 0);
});

test("sim guard: { guard: false } lets ambient globals through", () => {
  const r = Sim.run(
    Kyoot.gen(function* () {
      yield* Async.yieldNow;
      return typeof Date.now();
    }),
    { seed: 1, guard: false },
  );
  assert.deepEqual(r.exit, { ok: true, value: "number" });
});
