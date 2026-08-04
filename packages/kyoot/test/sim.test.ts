import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Clock,
  effect,
  Fail,
  Fiber,
  Kyoot,
  op,
  Random,
  Timeout,
  type Fiber as FiberRef,
  type Row,
  type RowOf,
} from "../src/index.ts";
import * as Sim from "../src/sim/index.ts";
import * as Tickets from "../examples/tickets.ts";

const { note: Note } = effect("io", { note: op<string>() });
const withNotes = <A, S extends Row>(program: Kyoot<A, S>) =>
  Kyoot.defer(() => {
    const seen: string[] = [];
    return program
      .pipe(
        Note.handle((s) => {
          seen.push(s);
        }),
      )
      .map((value) => ({ value, seen }));
  });

const worker = (name: string, n: number) =>
  Kyoot.gen(function* () {
    for (let i = 0; i < n; i++) yield* Note(`${name}${i}`);
    return name;
  });

const three = withNotes(Fiber.all([worker("a", 3), worker("b", 3), worker("c", 3)]));

test("sim: the same seed gives the same trace", () => {
  for (const seed of [0, 1, 7, 12345]) {
    const a = Sim.run(three, { seed });
    const b = Sim.run(three, { seed });
    assert.equal(Sim.format(a.trace), Sim.format(b.trace));
    assert.ok(a.exit.ok && b.exit.ok);
    assert.deepEqual(a.exit.value.seen, b.exit.value.seen);
    assert.deepEqual(a.exit.value.value, ["a", "b", "c"]);
  }
});

test("sim: different seeds explore different interleavings", () => {
  const orders = new Set<string>();
  for (let seed = 0; seed < 50; seed++) {
    const r = Sim.run(three, { seed });
    assert.ok(r.exit.ok);
    orders.add(r.exit.value.seen.join(" "));
  }
  assert.ok(orders.size > 20, `only ${orders.size} distinct orders`);
});

test("sim: each fiber's own effects stay in program order", () => {
  for (let seed = 0; seed < 20; seed++) {
    const r = Sim.run(three, { seed });
    assert.ok(r.exit.ok);
    const { seen } = r.exit.value;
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
    const fibers: FiberRef<unknown, unknown>[] = [];
    const waitFor = (i: number) =>
      Kyoot.gen(function* () {
        yield* Clock.sleep(1);
        return yield* Fiber.join(fibers[i]!);
      });
    fibers.push(yield* Fiber.fork(waitFor(1), { name: "left" }));
    fibers.push(yield* Fiber.fork(waitFor(0), { name: "right" }));
    return yield* Fiber.join(fibers[0]!);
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
    while (true) yield* Fiber.yieldNow();
  });
  const r = Sim.run(spin, { seed: 0, maxSteps: 50 });
  assert.deepEqual(r.exit, { ok: false, cause: { _tag: "StepLimit", steps: 51 } });
});

test("sim: virtual time jumps to the next sleeper and now reads it", () => {
  const program = Kyoot.gen(function* () {
    const slow = yield* Fiber.fork(Clock.sleep(3_600_000).map(() => "slow"));
    const fast = yield* Fiber.fork(Clock.sleep(1_000).flatMap(() => Clock.now()));
    return [yield* Fiber.join(fast), yield* Fiber.join(slow), yield* Clock.now()];
  });
  const r = Sim.run(program, { seed: 1 });
  assert.deepEqual(r.exit, { ok: true, value: [1_000, "slow", 3_600_000] });
  assert.equal(r.now, 3_600_000);
});

test("sim: interrupt runs finalizers, including effects inside them, then join reports it", () => {
  const program = withNotes(
    Kyoot.gen(function* () {
      const child = yield* Fiber.fork(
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
      yield* Fiber.interrupt(child);
      yield* Note("after interrupt");
      return yield* Fiber.wait(child);
    }),
  );
  for (let seed = 0; seed < 10; seed++) {
    const r = Sim.run(program, { seed });
    assert.ok(r.exit.ok);
    assert.deepEqual(r.exit.value.seen, ["started", "cleaned up", "after interrupt"]);
    assert.deepEqual(r.exit.value.value, { ok: false, cause: { _tag: "Interrupted" } });
    assert.equal(r.now, 1_005);
  }
});

test("sim: interrupting a fiber that waits on another runs its cleanup and drops no one else", () => {
  const program = withNotes(
    Kyoot.gen(function* () {
      const slow = yield* Fiber.fork(Clock.sleep(50));
      const waiter = yield* Fiber.fork(
        Fiber.join(slow).pipe(Kyoot.ensuring(() => Note("waiter cleaned up"))),
      );
      yield* Clock.sleep(1);
      const bystander = yield* Fiber.fork(Fiber.yieldNow().flatMap(() => Note("bystander ran")));
      yield* Fiber.interrupt(waiter);
      yield* Fiber.join(bystander);
    }),
  );
  for (let seed = 0; seed < 20; seed++) {
    const r = Sim.run(program, { seed });
    assert.ok(r.exit.ok, Sim.showExit(r.exit));
    assert.deepEqual([...r.exit.value.seen].sort(), ["bystander ran", "waiter cleaned up"]);
  }
});

test("sim: joining an interrupted fiber never returns, not even during cleanup", () => {
  const program = withNotes(
    Kyoot.gen(function* () {
      const gone = yield* Fiber.fork(Clock.sleep(1_000));
      yield* Fiber.interrupt(gone);
      const f = yield* Fiber.fork(
        Kyoot.gen(function* () {
          try {
            yield* Clock.sleep(1_000);
          } finally {
            yield* Note("cleanup");
            yield* Fiber.join(gone);
            yield* Note("unreachable");
          }
        }),
      );
      yield* Clock.sleep(1);
      yield* Fiber.interrupt(f);
    }),
  );
  const r = Sim.run(program, { seed: 0 });
  assert.ok(r.exit.ok);
  assert.deepEqual(r.exit.value.seen, ["cleanup"]);
});

test("sim: a fiber interrupted while it interrupts another can still wait for that exit", () => {
  const exits: unknown[] = [];
  const program = Kyoot.gen(function* () {
    const slow = yield* Fiber.fork(Clock.sleep(1_000).pipe(Kyoot.ensuring(() => Clock.sleep(100))));
    yield* Clock.sleep(1);
    const f = yield* Fiber.fork(
      Kyoot.gen(function* () {
        try {
          yield* Fiber.interrupt(slow);
        } finally {
          exits.push(yield* Fiber.wait(slow));
        }
      }),
    );
    yield* Clock.sleep(1);
    yield* Fiber.interrupt(f);
  });
  Sim.run(program, { seed: 0 });
  assert.deepEqual(exits, [{ ok: false, cause: { _tag: "Interrupted" } }]);
});

test("sim: an interrupted fiber stays interrupted when its cleanup fails", () => {
  const flaky = Clock.sleep(1_000).pipe(Kyoot.ensuring(() => Fail.fail("cleanup failed")));
  const program = withNotes(
    Kyoot.gen(function* () {
      const f = yield* Fiber.fork(Fail.run(flaky).flatMap(() => Note("carried on")));
      yield* Clock.sleep(1);
      yield* Fiber.interrupt(f);
      return yield* Fiber.wait(f);
    }),
  );
  const r = Sim.run(program, { seed: 0 });
  assert.ok(r.exit.ok);
  assert.deepEqual(r.exit.value, {
    value: { ok: false, cause: { _tag: "Interrupted" } },
    seen: [],
  });
});

test("sim: cleanup that is already running finishes before an interrupt", () => {
  const release = function* () {
    yield* Note("release");
    yield* Clock.sleep(10);
    yield* Note("released");
  };
  const done = Clock.sleep(5).pipe(Kyoot.ensuring(release));
  const failed = Fail.fail("body").pipe(Kyoot.ensuring(release));
  const handled = Kyoot.gen(function* () {
    try {
      yield* Fail.fail("body");
    } finally {
      yield* release();
    }
  }).pipe(Fail.run);
  type Work = Kyoot<unknown, RowOf<typeof done> | RowOf<typeof failed>>;
  const works: ReadonlyArray<Work> = [done, failed, handled];
  for (const work of works) {
    const program = Fiber.timeout(
      8,
      work.pipe(
        Fail.run,
        Kyoot.ensuring(() => Note("outer")),
      ),
    );
    const r = Sim.run(withNotes(program.pipe(Fail.run)), { seed: 0 });
    assert.ok(r.exit.ok);
    const { value, seen } = r.exit.value;
    assert.ok(!value.ok && value.cause._tag === "Fail" && value.cause.error instanceof Timeout);
    assert.deepEqual(seen, ["release", "released", "outer"]);
  }
});

test("sim: a fiber that is interrupted during cleanup doesn't go on after it", () => {
  const program = withNotes(
    Kyoot.gen(function* () {
      const work = Kyoot.succeed(1).pipe(Kyoot.ensuring(() => Clock.sleep(10)));
      const f = yield* Fiber.fork(work.flatMap(() => Note("carried on")));
      yield* Clock.sleep(5);
      yield* Fiber.interrupt(f);
      return [yield* Fiber.wait(f), yield* Clock.now()];
    }),
  );
  const r = Sim.run(program, { seed: 0 });
  assert.ok(r.exit.ok);
  const interrupted = { ok: false, cause: { _tag: "Interrupted" } };
  assert.deepEqual(r.exit.value, { value: [interrupted, 10], seen: [] });
});

test("sim: an error in the cleanup of an interrupted fiber is how that fiber ends", () => {
  const broken = new Error("cleanup broke");
  const program = Kyoot.gen(function* () {
    const f = yield* Fiber.fork(
      Clock.sleep(100).pipe(
        Kyoot.ensuring(() => {
          throw broken;
        }),
      ),
    );
    yield* Clock.sleep(1);
    yield* Fiber.interrupt(f);
    return yield* Fiber.wait(f);
  });
  assert.deepEqual(Sim.run(program, { seed: 0 }).exit, {
    ok: true,
    value: { ok: false, cause: { _tag: "Defect", defect: broken } },
  });
});

test("sim: a fiber whose cleanup fails or aborts ends the way Fail.run would end it", () => {
  const { stop: Stop } = effect("test", { stop: op<void, never>() });
  const failing = <S extends Row>(cleanup: Kyoot<unknown, S>) =>
    Fail.fail("body").pipe(Kyoot.ensuring(() => cleanup));
  const twice = failing(Fail.fail("cleanup"));
  assert.deepEqual(Sim.run(twice, { seed: 0 }).exit, Kyoot.runSync(Fail.run(twice)));
  const aborted = failing(Stop()).pipe(Stop.control(() => "stopped"));
  assert.deepEqual(Sim.run(aborted, { seed: 0 }).exit, { ok: true, value: "stopped" });
});

test("sim: the trace shows handled effects as they run, and only those that do", () => {
  const program = (ran: string[]) =>
    Kyoot.gen(function* () {
      const f = yield* Fiber.fork(
        worker("f", 2).pipe(Kyoot.ensuring(() => Note("cleanup").flatMap(() => Note("cleaned")))),
      );
      yield* worker("main", 2);
      yield* Fiber.interrupt(f);
    }).pipe(
      Note.handle((s) => {
        ran.push(s);
      }),
    );
  for (let seed = 0; seed < 100; seed++) {
    const ran: string[] = [];
    const { trace } = Sim.run(program(ran), { seed });
    const shown = trace.map((e) => e.what).filter((what) => what.startsWith("io/note"));
    assert.deepEqual(
      shown,
      ran.map((s) => `io/note "${s}"`),
    );
  }
});

test("sim: a sleep of NaN wakes at once instead of hanging the clock", () => {
  const r = Sim.run(
    Clock.sleep(Number.NaN).flatMap(() => Clock.now()),
    { seed: 0 },
  );
  assert.deepEqual(r.exit, { ok: true, value: 0 });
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
    yield* Fiber.fork(Fiber.fork(guarded("grandchild")).flatMap(() => Clock.sleep(10_000)));
    yield* Fiber.fork(guarded("sibling"));
    yield* Clock.sleep(1);
    return "child done";
  });
  const program = withNotes(
    Kyoot.gen(function* () {
      const c = yield* Fiber.fork(child);
      const value = yield* Fiber.join(c);
      yield* Note(`joined: ${value}`);
      return value;
    }),
  );
  for (let seed = 0; seed < 10; seed++) {
    const r = Sim.run(program, { seed });
    assert.ok(r.exit.ok);
    assert.equal(r.exit.value.value, "child done");
    assert.deepEqual([...r.exit.value.seen].sort(), [
      "grandchild cleanup",
      "grandchild up",
      "joined: child done",
      "sibling cleanup",
      "sibling up",
    ]);
    assert.equal(r.exit.value.seen.at(-1), "joined: child done");
    assert.equal(r.now, 1);
  }
});

test("sim: main ending interrupts everything it left running", () => {
  const seen: string[] = [];
  const program = Kyoot.gen(function* () {
    yield* Fiber.fork(
      Clock.sleep(1_000_000).pipe(Kyoot.ensuring(() => Note("background stopped"))),
    );
    return "main";
  }).pipe(
    Note.handle((s) => {
      seen.push(s);
    }),
  );
  const r = Sim.run(program, { seed: 0 });
  assert.deepEqual(r.exit, { ok: true, value: "main" });
  assert.deepEqual(seen, ["background stopped"]);
  assert.equal(r.now, 0);
});

class Boom {
  readonly _tag = "Boom";
}

test("sim: join re-fails a child's failure and re-throws its defect", () => {
  const failing = Fiber.fork(Fail.fail(new Boom())).flatMap(Fiber.join);
  const failed = Sim.run(failing, { seed: 0 });
  assert.ok(!failed.exit.ok && failed.exit.cause._tag === "Fail");
  assert.ok(
    !failed.exit.ok && failed.exit.cause._tag === "Fail" && failed.exit.cause.error instanceof Boom,
  );

  const oops = new Error("oops");
  const throwing = Kyoot.gen(function* () {
    const f = yield* Fiber.fork(
      Kyoot.gen(function* () {
        yield* Fiber.yieldNow();
        throw oops;
      }),
    );
    return yield* Fiber.join(f);
  });
  assert.deepEqual(Sim.run(throwing, { seed: 0 }).exit, {
    ok: false,
    cause: { _tag: "Defect", defect: oops },
  });
});

test("sim: timeout fails after the deadline in virtual time and interrupts the work", () => {
  const slow = Clock.sleep(3_600_000)
    .map(() => "late")
    .pipe(Kyoot.ensuring(() => Note("work stopped")));
  const r = Sim.run(withNotes(Fail.run(Fiber.timeout(5_000, slow))), { seed: 0 });
  assert.ok(r.exit.ok);
  const inner = r.exit.value.value;
  assert.ok(!inner.ok && inner.cause._tag === "Fail" && inner.cause.error instanceof Timeout);
  assert.deepEqual(r.exit.value.seen, ["work stopped"]);
  assert.equal(r.now, 5_000);

  const quick = Sim.run(
    Fiber.timeout(
      5_000,
      Clock.sleep(100).map(() => "fast"),
    ),
    { seed: 0 },
  );
  assert.deepEqual(quick.exit, { ok: true, value: "fast" });
  assert.equal(quick.now, 100);
});

test("sim: ordinary handlers can sleep, fail, and draw seeded randomness", () => {
  const { flaky: Flaky } = effect("io", { flaky: op<void, number, string>() });
  const program = Flaky(undefined).pipe(
    Fail.catchAll((e: string) => e),
    Flaky.handle(() =>
      Kyoot.gen(function* () {
        if ((yield* Random.next()) < 0.5) return yield* Fail.fail("connection reset");
        yield* Clock.sleep(250);
        return 42;
      }),
    ),
  );
  const results = new Set<unknown>();
  for (let seed = 0; seed < 20; seed++) {
    const r = Sim.run(program, { seed });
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
  const { mystery: Mystery } = effect("test", { mystery: op<void, number>() });
  const r = Sim.run(Fiber.fork(Mystery() as Kyoot<number>).flatMap(Fiber.wait), {
    seed: 0,
  });
  assert.ok(r.exit.ok && !r.exit.value.ok && r.exit.value.cause._tag === "Defect");
});

test("demo: explore finds the ticket oversell, replays it, and passes the fix", () => {
  const plain = Sim.run(Tickets.withStore(Tickets.oneAfterTheOther), { seed: 0 });
  assert.ok(plain.exit.ok);
  assert.deepEqual(plain.exit.value.value, ["alice: got a ticket", "bob: sold out"]);

  const simRace = Tickets.withStore(Tickets.atTheSameTime);
  const found = Sim.explore(simRace, { seeds: 1000, check: Tickets.noOversell });
  assert.equal(found.ok, false);
  if (found.ok) return;
  assert.match(found.reason, /sold 1 ticket to 2 fans/);
  const replay = Sim.run(simRace, { seed: found.seed });
  assert.equal(Sim.format(replay.trace), Sim.format(found.result.trace));
  const fixed = Sim.explore(Tickets.withStore(Tickets.atTheSameTimeSafely), {
    seeds: 1000,
    check: Tickets.noOversell,
  });
  assert.deepEqual(fixed, { ok: true, runs: 1000 });
});

// Inline payments demo (formerly examples/sim/payments.ts): a charge behind a
// timeout, retried with backoff. Without an idempotency key a slow first
// attempt can still land after the retry charged again.
type ChargeRequest = { readonly order: string; readonly cents: number; readonly key?: string };
const { charge: Gateway } = effect("gateway", {
  charge: op<ChargeRequest, { readonly status: 200 | 503 }>(),
});

class GaveUp {
  readonly _tag = "GaveUp";
}

const payOrder = (order: string, cents: number, idempotent: boolean) =>
  Kyoot.gen(function* () {
    for (let attempt = 1; attempt <= 8; attempt++) {
      const key = idempotent ? `${order}-charge` : undefined;
      const reply = yield* Fail.run(
        Fiber.timeout(10_000, Gateway({ order, cents, key }), { name: "charge" }),
      );
      if (reply.ok && reply.value.status === 200) return `paid on attempt ${attempt}`;
      yield* Clock.sleep(Math.min(30_000 * 2 ** (attempt - 1), 3_600_000));
    }
    return yield* Fail.fail(new GaveUp());
  });

const withGateway = <A, S extends Row>(program: Kyoot<A, S>) =>
  Kyoot.defer(() => {
    const charges: string[] = [];
    const seen = new Set<string>();
    const handler = Gateway.handle((req) =>
      Kyoot.gen(function* () {
        const roll = yield* Random.next();
        if (roll < 0.3) {
          yield* Clock.sleep(200);
          return { status: 503 as const };
        }
        if (req.key === undefined || !seen.has(req.key)) charges.push(req.order);
        if (req.key !== undefined) seen.add(req.key);
        yield* Clock.sleep(roll < 0.5 ? 7_200_000 : 300);
        return { status: 200 as const };
      }),
    );
    return program.pipe(handler, Fail.run).map((outcome) => ({ outcome, charges }));
  });

const chargedOnce = (
  r: Sim.SimResult<
    { readonly outcome: Fail.Exit<unknown, unknown>; readonly charges: readonly string[] },
    unknown
  >,
) => {
  if (!r.exit.ok) return `unexpected ${Sim.showExit(r.exit)}`;
  const n = r.exit.value.charges.length;
  return n <= 1 || `order charged ${n} times (${Sim.showExit(r.exit.value.outcome)})`;
};

test("demo: virtual time finds the double charge behind a timeout and retry", () => {
  const naive = payOrder("order-42", 4_999, false);
  const safe = payOrder("order-42", 4_999, true);
  const found = Sim.explore(withGateway(naive), {
    seeds: 500,
    check: chargedOnce,
  });
  assert.equal(found.ok, false);
  assert.ok(!found.ok && found.result.now >= 10_000);
  assert.deepEqual(Sim.explore(withGateway(safe), { seeds: 500, check: chargedOnce }), {
    ok: true,
    runs: 500,
  });
});

const strategies = [
  Sim.random(),
  Sim.pct({ depth: 3, steps: 20 }),
  Sim.bounded({ preemptions: 2, steps: 20 }),
];

test("sim: every strategy is deterministic and records its choices", () => {
  for (const strategy of strategies) {
    for (const seed of [0, 5, 99]) {
      const a = Sim.run(three, { seed, strategy });
      const b = Sim.run(three, { seed, strategy });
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
      const a = Sim.run(three, { seed, strategy });
      const b = Sim.run(three, { seed, strategy: Sim.replay(a.choices) });
      assert.equal(Sim.format(b.trace), Sim.format(a.trace));
      assert.ok(a.exit.ok && b.exit.ok);
      assert.deepEqual(b.exit.value.seen, a.exit.value.seen);
      assert.deepEqual(b.choices, a.choices);
    }
  }
});

test("sim: replay tolerates edited choices", () => {
  const a = Sim.run(three, { seed: 4 });
  const b = Sim.run(three, { seed: 4, strategy: Sim.replay(a.choices.slice(0, 3)) });
  assert.ok(b.exit.ok);
  assert.deepEqual(b.exit.value.value, ["a", "b", "c"]);
});

test("sim: bounded keeps one fiber running except at its preemption points", () => {
  const switches = (strategy: Sim.Strategy, seed = 1) => {
    const r = Sim.run(three, { seed, strategy });
    assert.ok(r.exit.ok);
    const { seen } = r.exit.value;
    return seen.filter((s, i) => i > 0 && s[0] !== seen[i - 1]![0]).length;
  };
  for (let seed = 0; seed < 10; seed++) {
    assert.ok(switches(Sim.bounded({ preemptions: 0 }), seed) <= 2);
  }
  assert.ok(switches(Sim.random(), 1) > 3);
});

// Inline stale-cache demo (formerly examples/sim/rare.ts): a refresh reads the
// config version, loads its data, then stores it in a cache that an update
// can bump past and clear in between.
const { version: RareVersion } = effect("config", { version: op<void, number>() });
const { bump: RareBump } = effect("config", { bump: op<void, number>() });
const { load: RareLoad } = effect("config", { load: op<number, string>() });
const { get: RareCacheGet } = effect("cache", { get: op<void, string | undefined>() });
const { put: RareCachePut } = effect("cache", { put: op<{ version: number; data: string }>() });
const { clear: RareCacheClear } = effect("cache", { clear: op() });
const { audit: RareAudit } = effect("test", { audit: op<string>() });

const rareRefresh = Kyoot.gen(function* () {
  for (let i = 0; i < 30; i++) yield* RareAudit("refresh tick");
  const version = yield* RareVersion();
  const data = yield* RareLoad(version);
  yield* RareCachePut({ version, data });
});

const rareUpdate = Kyoot.gen(function* () {
  for (let i = 0; i < 30; i++) yield* RareAudit("update tick");
  yield* RareBump();
  for (let i = 0; i < 12; i++) yield* RareAudit("update notify");
  yield* RareCacheClear();
});

const rareHandler = Kyoot.gen(function* () {
  for (let i = 0; i < 40; i++) yield* RareCacheGet();
});

const rareProgram = Kyoot.gen(function* () {
  const fibers = [
    yield* Fiber.fork(rareRefresh, { name: "refresh" }),
    yield* Fiber.fork(rareUpdate, { name: "update" }),
    yield* Fiber.fork(rareHandler, { name: "req1" }),
    yield* Fiber.fork(rareHandler, { name: "req2" }),
  ];
  for (const fiber of fibers) yield* Fiber.join(fiber);
});

type RareConfig = {
  readonly version: number;
  readonly cached: { readonly version: number; readonly data: string } | undefined;
};

const rareWithStore = Kyoot.defer(() => {
  let version = 1;
  let cached: { version: number; data: string } | undefined;
  return rareProgram
    .pipe(
      RareVersion.handle(() => version),
      RareBump.handle(() => ++version),
      RareLoad.handle((v) => `config v${v}`),
      RareCacheGet.handle(() => cached?.data),
      RareCachePut.handle((entry) => {
        cached = entry;
      }),
      RareCacheClear.handle(() => {
        cached = undefined;
      }),
      RareAudit.handle(() => undefined),
    )
    .map((): RareConfig => ({ version, cached }));
});

const rareCurrent = (c: RareConfig) =>
  c.cached === undefined ||
  c.cached.version === c.version ||
  `cache holds v${c.cached.version}, config is v${c.version}`;

const rareFresh = (r: Sim.SimResult<RareConfig, unknown>) =>
  !r.exit.ok || rareCurrent(r.exit.value);

test("sim: PCT finds a rare stale-cache bug that random scheduling mostly misses", () => {
  const found = Sim.explore(rareWithStore, {
    seeds: 500,
    check: rareFresh,
    strategy: Sim.pct({ depth: 2, steps: 200 }),
  });
  assert.ok(!found.ok);
  assert.equal(found.strategy, "pct(depth=2)");
  const again = Sim.run(rareWithStore, {
    seed: found.seed,
    strategy: Sim.replay(found.result.choices),
  });
  assert.notEqual(rareFresh(again), true);
  assert.equal(Sim.format(again.trace), Sim.format(found.result.trace));

  const count = (strategy: Sim.Strategy) => {
    let n = 0;
    for (let seed = 0; seed < 500; seed++) {
      if (rareFresh(Sim.run(rareWithStore, { seed, strategy })) !== true) n++;
    }
    return n;
  };
  const pct = count(Sim.pct({ depth: 2, steps: 200 }));
  const random = count(Sim.random());
  assert.ok(pct >= 2, `pct hit ${pct}`);
  assert.ok(random * 3 <= pct, `random ${random} vs pct ${pct}`);
});

const { "counter.read": Read } = effect("io", { "counter.read": op<void, number>() });
const { "counter.write": Write } = effect("io", { "counter.write": op<number>() });
const increment = Kyoot.gen(function* () {
  for (let i = 0; i < 5; i++) yield* Note("noise");
  const v = yield* Read(undefined);
  yield* Write(v + 1);
});
const chatter = Kyoot.gen(function* () {
  for (let i = 0; i < 6; i++) yield* Note("noise");
});
const lost = Kyoot.defer(() => {
  let value = 0;
  return Fiber.all([increment, increment, chatter])
    .pipe(
      Read.handle(() => value),
      Write.handle((v) => {
        value = v;
      }),
      Note.handle(() => undefined),
    )
    .map(() => value);
});
const lostCheck = (r: Sim.SimResult<number, unknown>) => r.exit.ok && r.exit.value === 2;

test("shrink: a failing run stays failing, is never longer, and reaches the minimal preemptions", () => {
  for (const strategy of [Sim.random(), Sim.pct({ depth: 3, steps: 60 })]) {
    const found = Sim.explore(lost, { check: lostCheck, seeds: 500, strategy, shrink: false });
    assert.ok(!found.ok);
    assert.equal(found.shrunk, undefined);
    const shrunk = Sim.shrink(lost, found.result, { check: lostCheck });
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
      strategy: Sim.replay(shrunk.result.choices),
    });
    assert.notEqual(lostCheck(again), true);
    assert.equal(Sim.format(again.trace), Sim.format(shrunk.result.trace));
  }
});

test("shrink: deterministic, and explore shrinks by default", () => {
  const a = Sim.explore(lost, { check: lostCheck, seeds: 500 });
  const b = Sim.explore(lost, { check: lostCheck, seeds: 500 });
  assert.ok(!a.ok && !b.ok && a.shrunk !== undefined && b.shrunk !== undefined);
  assert.deepEqual(a.shrunk.result.choices, b.shrunk.result.choices);
  assert.equal(Sim.format(a.shrunk.result.trace), Sim.format(b.shrunk.result.trace));
  assert.equal(a.shrunk.runs, b.shrunk.runs);
  assert.equal(a.shrunk.after.preemptions, 1);
});

test("shrink: the ticket race shrinks to one preemption between the two fans", () => {
  const found = Sim.explore(Tickets.withStore(Tickets.atTheSameTime), {
    seeds: 1000,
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
  const found = Sim.explore(rareWithStore, {
    seeds: 500,
    check: rareFresh,
    strategy: Sim.pct({ depth: 2, steps: 200 }),
  });
  assert.ok(!found.ok && found.shrunk !== undefined);
  assert.ok(found.shrunk.after.preemptions < found.shrunk.before.preemptions);
  assert.notEqual(rareFresh(found.shrunk.result), true);
});

test("shrink: a run that passes the check is returned unchanged", () => {
  const ok = Sim.run(lost, { seed: 0 });
  const shrunk = Sim.shrink(lost, ok, { check: () => false as boolean });
  assert.equal(shrunk.after.steps, ok.steps);
});

test("shrink: a livelock keeps its length and loses the preemptions it doesn't need", () => {
  const spin = Kyoot.gen(function* () {
    while (true) yield* Fiber.yieldNow();
  });
  const found = Sim.explore(Fiber.all([spin, spin]), { seeds: 1, maxSteps: 50 });
  assert.ok(!found.ok && found.shrunk !== undefined);
  assert.ok(found.shrunk.before.preemptions > 0);
  assert.deepEqual(found.shrunk.after, { steps: found.shrunk.before.steps, preemptions: 0 });
});

test("format: a trace can have more events than a call can take arguments", () => {
  const trace = Array.from({ length: 200_000 }, () => ({ time: 1, fiber: "main", what: "tick" }));
  assert.equal(Sim.format(trace).split("\n").length, trace.length);
});

test("format: an error that contains itself is shown once", () => {
  const error: { readonly _tag: "Loop"; self?: unknown } = { _tag: "Loop" };
  error.self = error;
  assert.equal(Sim.showExit(Sim.run(Fail.fail(error), { seed: 0 }).exit), "fail Loop([Circular])");
});

test("format: a fiber's consecutive events share one name", () => {
  const trace = Sim.run(withNotes(Fiber.all([worker("a", 2)])), { seed: 0 }).trace;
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

class NotFound {
  readonly _tag = "NotFound";
  readonly key: string;
  constructor(key: string) {
    this.key = key;
  }
}
const { lookup: Lookup } = effect("db", { lookup: op<string, number, NotFound>() });
const lookup = (key: string) =>
  Kyoot.gen(function* () {
    return yield* Lookup(key);
  });
const lookupHandler = Lookup.handle((key) =>
  Kyoot.gen(function* () {
    if (key === "missing") return yield* Fail.fail(new NotFound(key));
    if (key === "slow") {
      yield* Clock.sleep(5);
      return yield* Fail.fail(new NotFound(key));
    }
    const now = yield* Clock.now();
    return key.length + now;
  }),
);

test("sim: a handler can fail with a typed error", () => {
  const ok = Sim.run(lookup("abc").pipe(lookupHandler), { seed: 1 });
  assert.deepEqual(ok.exit, { ok: true, value: 3 });
  const failed = Sim.run(lookup("missing").pipe(lookupHandler), { seed: 1 });
  assert.deepEqual(failed.exit, {
    ok: false,
    cause: { _tag: "Fail", error: new NotFound("missing") },
  });
  const slow = Sim.run(lookup("slow").pipe(lookupHandler), { seed: 1 });
  assert.equal(slow.now, 5);
  assert.ok(!slow.exit.ok);
});

test("sim: a typed handler failure is catchable and reaches a joined fiber", () => {
  const program = Kyoot.gen(function* () {
    const fiber = yield* Fiber.fork(lookup("missing"));
    const exit = yield* Fiber.wait(fiber);
    const recovered = yield* lookup("missing").pipe(Fail.catchAll((e: NotFound) => e.key.length));
    return [exit, recovered] as const;
  }).pipe(lookupHandler);
  const r = Sim.run(program, { seed: 2 });
  assert.deepEqual(r.exit, {
    ok: true,
    value: [{ ok: false, cause: { _tag: "Fail", error: new NotFound("missing") } }, 7],
  });
});

test("sim: a throwing deferred factory is a defect and a broken strategy throws out", () => {
  const broken = Sim.run(
    Kyoot.defer((): Kyoot<never, never> => {
      throw new Error("factory broke");
    }),
    { seed: 1 },
  );
  assert.ok(!broken.exit.ok && broken.exit.cause._tag === "Defect");
  assert.match(String((broken.exit.cause as { defect: Error }).defect.message), /factory broke/);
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
});
