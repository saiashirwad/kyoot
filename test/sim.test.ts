import assert from "node:assert/strict";
import { test } from "node:test";
import { chargedOnce, payment } from "../examples/charge.ts";
import * as Tickets from "../examples/tickets.ts";
import { Clock, effect, Fail, Fiber, Kyoot, op, Random } from "../src/index.ts";
import { showTime } from "../src/sim/format.ts";
import * as Sim from "../src/sim/index.ts";
import { cacheIsFresh, lostUpdate, nothingLost, staleCache } from "./races.ts";
import { collect } from "./support.ts";

const Log = effect("log", { write: op<string>() });
const Idle = effect("idle", { tick: op() });

const worker = (name: string) =>
  Kyoot.gen(function* () {
    for (let i = 0; i < 3; i++) yield* Log.write(`${name}${i}`);
    return name;
  });
const three = Fiber.all(["a", "b", "c"].map(worker), { names: ["a", "b", "c"] }).pipe(
  collect(Log.write),
);
const orderOf = (options: Sim.RunOptions) => {
  const { exit } = Sim.run(three, options);
  assert.ok(exit.ok);
  assert.deepEqual(exit.value[0], ["a", "b", "c"]);
  return exit.value[1];
};

const strategies = {
  random: Sim.random,
  pct: Sim.pct({ depth: 3, steps: 20 }),
  bounded: Sim.bounded({ preemptions: 2, steps: 20 }),
};

for (const [name, strategy] of Object.entries(strategies)) {
  test(`${name}: a seed always gives the same run, and so does its schedule`, () => {
    for (const seed of [0, 5, 99]) {
      const run = Sim.run(three, { seed, strategy });
      assert.deepEqual(Sim.run(three, { seed, strategy }), run);
      const replayed = Sim.run(three, { seed, strategy: Sim.replay(run.schedule) });
      assert.deepEqual(replayed, run);
    }
  });
}

test("different seeds interleave fibers differently, but keep each one's own order", () => {
  const orders = new Set<string>();
  for (let seed = 0; seed < 50; seed++) {
    const order = orderOf({ seed });
    orders.add(order.join());
    for (const name of ["a", "b", "c"]) {
      const own = order.filter((line) => line.startsWith(name));
      assert.deepEqual(own, [`${name}0`, `${name}1`, `${name}2`]);
    }
  }
  assert.ok(orders.size > 20, `only ${orders.size} distinct orders`);
});

test("replay goes on by itself where the schedule doesn't fit the program", () => {
  const { schedule } = Sim.run(three, { seed: 4 });
  orderOf({ seed: 4, strategy: Sim.replay(schedule.slice(0, 3)) });
  orderOf({ seed: 4, strategy: Sim.replay(schedule.map((id) => id + 1)) });
});

test("bounded and pct switch where a fiber stops by itself, and at as many turns as they may", () => {
  const most = (strategy: Sim.Strategy) =>
    Math.max(
      ...Array.from({ length: 200 }, (_, seed) => {
        const order = orderOf({ seed, strategy });
        return order.filter((line, i) => i > 0 && line[0] !== order[i - 1]![0]).length;
      }),
    );
  for (const extra of [0, 1, 2]) {
    assert.equal(most(Sim.bounded({ preemptions: extra, steps: 20 })), 2 + extra);
    assert.equal(most(Sim.pct({ depth: 1 + extra, steps: 20 })), 2 + extra);
  }
  assert.ok(most(Sim.random) > 5);
});

test("a strategy that throws is a mistake in the test, not in the program", () => {
  const strategy = () => () => {
    throw new Error("strategy broke");
  };
  assert.throws(() => Sim.run(Clock.sleep(1), { seed: 0, strategy }), /strategy broke/);
});

test("time jumps to whoever wakes up next", () => {
  const program = Kyoot.gen(function* () {
    const slow = yield* Fiber.fork(Clock.sleep(3_600_000).map(() => "slow"));
    const fast = yield* Fiber.fork(Clock.sleep(1_000).flatMap(() => Clock.now()));
    return [yield* Fiber.join(fast), yield* Fiber.join(slow), yield* Clock.now()];
  });
  const { exit, now } = Sim.run(program, { seed: 1 });
  assert.deepEqual(exit, { ok: true, value: [1_000, "slow", 3_600_000] });
  assert.equal(now, 3_600_000);
});

test("a sleep of no time, or of NaN, wakes up at once", () => {
  for (const ms of [0, -5, Number.NaN]) {
    const { exit } = Sim.run(
      Clock.sleep(ms).flatMap(() => Clock.now()),
      { seed: 0 },
    );
    assert.deepEqual(exit, { ok: true, value: 0 });
  }
});

test("a sleep without an end never wakes up, and is a deadlock if nothing else can happen", () => {
  const { exit, now } = Sim.run(Clock.sleep(Infinity), { seed: 0 });
  assert.deepEqual([Sim.showExit(exit), now], ["deadlock (main sleeps forever)", 0]);
  const race = Fiber.race([Clock.sleep(Infinity), Clock.sleep(5).map(() => "won")]);
  assert.deepEqual(Sim.run(race, { seed: 0 }).exit, { ok: true, value: "won" });
});

test("a time is rounded before it is split up, so it never has 60 seconds", () => {
  const times = [0.5, 1_500, 59_999.9999, 119_999.9999, 3_599_999.9999];
  assert.deepEqual(times.map(showTime), ["0.5ms", "1.5s", "1m00s", "2m00s", "1h00m00s"]);
});

test("the seed also decides what is random", () => {
  const roll = (seed: number) => Sim.run(Random.int(1_000_000), { seed }).exit;
  assert.deepEqual(roll(5), roll(5));
  assert.notDeepEqual(roll(6), roll(5));
});

test("fibers that wait for each other are a deadlock", () => {
  const program = Kyoot.gen(function* () {
    const fibers: Fiber<unknown, unknown>[] = [];
    yield* Fiber.join(yield* Fiber.fork(Fiber.fork(Clock.sleep(1)), { name: "ended" }));
    const waitFor = (i: number) => Clock.sleep(1).flatMap(() => Fiber.join(fibers[i]!));
    fibers.push(yield* Fiber.fork(waitFor(1), { name: "left" }));
    fibers.push(yield* Fiber.fork(waitFor(0), { name: "right" }));
    return yield* Fiber.join(fibers[0]!);
  });
  assert.equal(
    Sim.showExit(Sim.run(program, { seed: 3 }).exit),
    "deadlock (main waits for left; left waits for right; right waits for left)",
  );
});

const spin = Kyoot.gen(function* () {
  while (true) yield* Fiber.yieldNow();
});

test("a program that never ends is stopped at maxSteps", () => {
  const { exit, schedule } = Sim.run(spin, { seed: 0, maxSteps: 50 });
  assert.deepEqual(exit, { ok: false, cause: { _tag: "StepLimit", steps: 50 } });
  assert.equal(schedule.length, 50);
});

test("an effect without a handler is an error in the fiber that performs it", () => {
  const program = Fiber.fork(Log.write("x") as Kyoot<void>).flatMap(Fiber.join);
  const { exit, trace } = Sim.run(program, { seed: 0 });
  assert.match(Sim.showExit(exit), /no handler for effect 'log\/write' in fiber #1/);
  assert.ok(trace.some(({ fiber, what }) => fiber === "#1" && what === "unhandled log/write"));
});

test("a trace tells what each fiber did, and when", () => {
  const program = Kyoot.gen(function* () {
    const job = yield* Fiber.fork(
      Clock.sleep(7_265_000).pipe(Kyoot.ensuring(() => Log.write("tidy up"))),
      { name: "job" },
    );
    yield* Clock.sleep(40);
    yield* Random.next();
    yield* Clock.sleep(1_500);
    yield* Fiber.interrupt(job);
    yield* Fiber.timeout(605_250, Clock.sleep(1_000_000), { name: "call" }).pipe(
      Fail.catchTag("Timeout", () => Log.write("x".repeat(80))),
    );
    yield* Idle.tick();
    return yield* Fail.fail({ _tag: "NotFound", key: "k" });
  }).pipe(
    Log.handle({ write: () => {} }),
    Idle.tick.handle(() => {}),
  );
  const strategy = Sim.bounded({ preemptions: 0 });
  const { trace } = Sim.run(program, { seed: 1, strategy });
  assert.equal(
    `\n${Sim.format(trace)}\n`,
    `
      0ms  main        fork job
      0ms              sleep 40ms
      0ms  job         sleep 2h01m05s
     40ms  main        random → 0.353
     40ms              sleep 1.5s
    1.54s              interrupt job
    1.54s  job         log/write "tidy up"
    1.54s              done: interrupted
    1.54s  main        fork call
    1.54s              fork call.timer
    1.54s              wait for call, call.timer
    1.54s  call.timer  sleep 10m05.25s
    1.54s  call        sleep 16m40s
10m06.79s  call.timer  done: fail Timeout(605250)
10m06.79s  main        interrupt call, call.timer
10m06.79s  call        done: interrupted
10m06.79s  main        log/write "${"x".repeat(56)}...
10m06.79s              idle/tick
10m06.79s              done: fail NotFound("k")
`,
  );
});

test("a trace shows handled effects as they run, and only those that do", () => {
  const program = Kyoot.gen(function* () {
    const f = yield* Fiber.fork(
      worker("f").pipe(
        Kyoot.ensuring(() => Log.write("cleanup").flatMap(() => Log.write("cleaned"))),
      ),
    );
    yield* worker("main");
    yield* Fiber.interrupt(f);
  }).pipe(collect(Log.write));
  for (let seed = 0; seed < 100; seed++) {
    const { exit, trace } = Sim.run(program, { seed });
    assert.ok(exit.ok);
    const shown = trace.map(({ what }) => what).filter((what) => what.startsWith("log/write"));
    assert.deepEqual(
      shown,
      exit.value[1].map((line) => `log/write "${line}"`),
    );
  }
});

test("a trace tells which fiber ended a program", () => {
  const job = Fiber.fork(Log.write("x"), { name: "job" }).flatMap(Fiber.join);
  const program = Kyoot.gen(function* () {
    return yield* Fiber.join(yield* Fiber.fork(job, { name: "outer" }));
  }).pipe(Log.write.control(() => "stopped"));
  const strategy = Sim.bounded({ preemptions: 0 });
  assert.deepEqual(Sim.format(Sim.run(program, { seed: 0, strategy }).trace).split("\n"), [
    "main   fork outer",
    "       wait for outer",
    "outer  fork job",
    "       wait for job",
    `job    log/write "x"`,
    "       end outer",
    "       done: interrupted",
    "outer  end main",
    "       done: interrupted",
    `main   done: ok "stopped"`,
  ]);
});

test("a trace has no times if no time passes, and can name the fiber on every line", () => {
  const { trace } = Sim.run(worker("a").pipe(Log.handle({ write: () => {} })), { seed: 0 });
  const [first, ...rest] = [`log/write "a0"`, `log/write "a1"`, `log/write "a2"`, `done: ok "a"`];
  assert.deepEqual(Sim.format(trace).split("\n"), [
    `main  ${first}`,
    ...rest.map((what) => `      ${what}`),
  ]);
  assert.deepEqual(
    Sim.format(trace, { collapse: false }).split("\n"),
    [first, ...rest].map((what) => `main  ${what}`),
  );
});

test("a trace can be longer than a call can take arguments", () => {
  const trace = Array.from({ length: 200_000 }, () => ({ time: 1, fiber: "main", what: "tick" }));
  assert.equal(Sim.format(trace).split("\n").length, trace.length);
});

test("an error that contains itself is shown once", () => {
  const error: { readonly _tag: "Loop"; self?: unknown } = { _tag: "Loop" };
  error.self = error;
  assert.equal(Sim.showExit(Sim.run(Fail.fail(error), { seed: 0 }).exit), "fail Loop([Circular])");
});

test("explore runs one seed after another, until one fails", () => {
  const seeds: number[] = [];
  const failsAt = (bad: number) => ({
    seeds: 4,
    shrink: false,
    check: ({ seed }: { readonly seed: number }) => (seeds.push(seed), seed !== bad),
  });
  assert.deepEqual(Sim.explore(Fiber.yieldNow(), failsAt(9)), { ok: true, runs: 4 });
  const failed = Sim.explore(Fiber.yieldNow(), failsAt(2));
  assert.deepEqual(seeds, [0, 1, 2, 3, 0, 1, 2]);
  assert.ok(!failed.ok);
  assert.deepEqual([failed.runs, failed.found.seed, failed.reason], [3, 2, "check failed: ok"]);
});

test("tickets example: finds the oversell, and nothing wrong with the fix", () => {
  const calm = Sim.run(Tickets.withStore(Tickets.oneAfterTheOther), { seed: 0 });
  assert.ok(calm.exit.ok);
  assert.deepEqual(calm.exit.value.value, ["alice: got a ticket", "bob: sold out"]);

  const options = { seeds: 1_000, check: Tickets.noOversell };
  const race = Sim.explore(Tickets.withStore(Tickets.atTheSameTime), options);
  assert.ok(!race.ok);
  assert.equal(race.reason, "sold 1 ticket to 2 fans");
  const reads = Sim.format(race.result.trace, { collapse: false })
    .split("\n")
    .filter((line) => line.includes("db/get"));
  assert.deepEqual(
    reads.map((line) => line.split(" ")[0]),
    ["alice", "bob"],
  );
  const fixed = Sim.explore(Tickets.withStore(Tickets.atTheSameTimeSafely), options);
  assert.deepEqual(fixed, { ok: true, runs: 1_000 });
});

test("finds a double charge that takes hours to happen", () => {
  const race = Sim.explore(payment(false), { seeds: 500, check: chargedOnce });
  assert.ok(!race.ok && race.found.now >= 10_000);
  assert.equal(Sim.explore(payment(true), { seeds: 500, check: chargedOnce }).ok, true);
});

test("exhaust goes through every schedule once, and explore finds no others", () => {
  const steps = (n: number) =>
    Kyoot.gen(function* () {
      for (let i = 0; i < n; i++) yield* Fiber.yieldNow();
    });
  const program = Fiber.all([steps(1), steps(2)]);
  const schedules: string[] = [];
  const check: Sim.Check<unknown, unknown> = ({ schedule }) => schedules.push(schedule.join()) > 0;
  const all = Sim.exhaust(program, { check });
  assert.deepEqual(all, { ok: true, runs: schedules.length, complete: true });
  const every = new Set(schedules);
  assert.equal(every.size, schedules.length);

  schedules.length = 0;
  Sim.explore(program, { seeds: 5_000, check });
  assert.deepEqual(new Set(schedules), every);
});

test("exhaust finds the oversell, proves the fix, and tells if it didn't get to the end", () => {
  const check = Tickets.noOversell;
  const oversold = Sim.exhaust(Tickets.withStore(Tickets.atTheSameTime), { check });
  assert.ok(!oversold.ok && oversold.result.preemptions === 1);
  const safe = Tickets.withStore(Tickets.atTheSameTimeSafely);
  const proven = Sim.exhaust(safe, { check });
  assert.ok(proven.ok && proven.complete && proven.runs > 1_000);
  assert.deepEqual(Sim.exhaust(safe, { check, maxRuns: 10 }), {
    ok: true,
    runs: 10,
    complete: false,
  });
});

test("pct finds a rare race far more often than random does", () => {
  const hits = (strategy: Sim.Strategy) => {
    let n = 0;
    for (let seed = 0; seed < 500; seed++) {
      if (cacheIsFresh(Sim.run(staleCache, { seed, strategy })) !== true) n++;
    }
    return n;
  };
  const pct = hits(Sim.pct({ depth: 2, steps: 200 }));
  const random = hits(Sim.random);
  assert.ok(pct >= 2 && random * 3 <= pct, `random ${random}, pct ${pct}`);
});

test("shrinks each race to the one switch that it takes", () => {
  const pct = Sim.pct({ depth: 3, steps: 200 });
  const shrinks = <A>(
    program: Kyoot<A, any>,
    check: Sim.Check<A, never>,
    ...strategies: Sim.Strategy[]
  ) => {
    const racy = program as Sim.SimProgram<A, never>;
    for (const strategy of strategies) {
      const race = Sim.explore(racy, { seeds: 1_000, check, strategy });
      assert.ok(!race.ok && race.found.preemptions > 0);
      const { seed, schedule, preemptions } = race.result;
      assert.equal(preemptions, 1);
      assert.ok(schedule.length <= race.found.schedule.length);
      assert.notEqual(check(race.result), true);
      assert.deepEqual(Sim.run(racy, { seed, strategy: Sim.replay(schedule) }), race.result);
    }
  };
  shrinks(lostUpdate, nothingLost, Sim.random, pct);
  const bounded = Sim.bounded({ preemptions: 2, steps: 20 });
  const tickets = Tickets.withStore(Tickets.atTheSameTime);
  shrinks(tickets, Tickets.noOversell, Sim.random, pct, bounded);
  shrinks(staleCache, cacheIsFresh, pct);
});

test("shrinks a run to as few switches as its bug takes", () => {
  const bugs = [
    { order: ["a1", "b0", "a2"], switches: 1 },
    { order: ["a0", "b0", "a1", "c0", "a2"], switches: 2 },
    { order: ["a0", "b0", "a1", "b1", "a2"], switches: 3 },
  ];
  for (const { order, switches } of bugs) {
    const check: Sim.Check<readonly [unknown, string[]], never> = ({ exit }) => {
      const happened = exit.ok ? exit.value[1] : [];
      return happened.reduce((n, step) => (step === order[n] ? n + 1 : n), 0) < order.length;
    };
    const left: number[] = [];
    for (let seed = 0; left.length < 10; seed++) {
      const found = Sim.run(three, { seed });
      if (!check(found)) left.push(Sim.shrink(three, found, { check }).preemptions);
    }
    assert.deepEqual(new Set(left), new Set([switches]));
  }
});

test("shrinking doesn't take a run that it cut short itself for the failure", () => {
  const program = Kyoot.gen(function* () {
    let flag = false;
    const spins = Kyoot.gen(function* () {
      while (!flag) yield* Fiber.yieldNow();
      return yield* Fail.fail("found it");
    });
    const sets = Fiber.yieldNow().map(() => {
      flag = true;
    });
    yield* Fiber.all([spins, sets]);
  });
  for (let seed = 0; seed < 50; seed++) {
    const shrunk = Sim.shrink(program, Sim.run(program, { seed }));
    assert.equal(Sim.showExit(shrunk.exit), 'fail "found it"', `seed ${seed}`);
  }
});

test("shrinking is optional, and leaves a run alone that it can't make fail again", () => {
  const options = { seeds: 500, check: nothingLost };
  const race = Sim.explore(lostUpdate, { ...options, shrink: false });
  assert.ok(!race.ok && race.result === race.found);
  const fine = Sim.run(lostUpdate, { seed: 0, strategy: Sim.bounded({ preemptions: 0 }) });
  assert.equal(Sim.shrink(lostUpdate, fine, options), fine);
});

test("shrinks a program that never ends to one that doesn't switch at all", () => {
  const race = Sim.explore(Fiber.all([spin, spin]), { seeds: 1, maxSteps: 50 });
  assert.ok(!race.ok && race.found.preemptions > 0);
  assert.equal(race.reason, "gave up after 50 steps");
  assert.equal(race.result.preemptions, 0);
});
