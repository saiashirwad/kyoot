import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Clock,
  effect,
  Fail,
  Fiber,
  Kyoot,
  op,
  Timeout,
  type OpsOf,
  type Row,
  type RowOf,
} from "../src/index.ts";
import * as Sim from "../src/sim/index.ts";
import { collect } from "./support.ts";

const Log = effect("log", { write: op<string>() });
const { write } = Log;

/** Runs a program with each of these seeds. All of them should end the same. */
const run = <A, S extends Row>(program: Sim.SimProgram<A, S>, seeds = 10) => {
  const results = Array.from({ length: seeds }, (_, seed) => Sim.run(program, { seed }));
  for (const { exit, now } of results) {
    assert.deepEqual([exit, now], [results[0]!.exit, results[0]!.now]);
  }
  return results[0]!;
};

/** The same, for a program that writes to the log. */
const logged = <A, S extends Row>(program: Kyoot<A, S>, seeds?: number) => {
  const { exit, now } = run(program.pipe(collect(write)) as Sim.SimProgram<any, never>, seeds);
  assert.ok(exit.ok, Sim.showExit(exit));
  const [value, log] = exit.value as readonly [A, string[]];
  return { value, log, now };
};

const interrupted = { ok: false, cause: { _tag: "Interrupted" } };

class Boom {
  readonly _tag = "Boom";
}

// Handlers.

test("the handlers around a fork answer the fiber, however deep it is", () => {
  const Name = effect("name", { get: op<void, string>() });
  const child = Name.get().map((name) => `child of ${name}`);
  const program = Kyoot.gen(function* () {
    const f = yield* Fiber.fork(Fiber.fork(child).flatMap(Fiber.join));
    return [yield* Name.get(), yield* Fiber.join(f)];
  }).pipe(Name.handle({ get: () => "ada" }));
  assert.deepEqual(run(program).exit, { ok: true, value: ["ada", "child of ada"] });
});

test("a fiber that a handler forks gets the handlers outside of that one", () => {
  const Door = effect("door", { open: op<void, string>(), knock: op<void, string>() });
  const by = (who: string) => Door.open.handle(() => who);
  const program = Door.knock().pipe(
    by("inside"),
    Door.knock.handle(() => Fiber.fork(Door.open()).flatMap(Fiber.join)),
    by("outside"),
  );
  assert.deepEqual(run(program).exit, { ok: true, value: "outside" });
});

test("a failure of a handler reaches whoever joins the fiber", () => {
  const Db = effect("db", { find: op<string, number, Boom>() });
  const db = Db.find.handle(function* (key) {
    yield* Clock.sleep(5);
    return key === "" ? yield* Fail.fail(new Boom()) : key.length;
  });
  const find = (key: string) => Fiber.fork(Db.find(key)).flatMap(Fiber.join);
  assert.deepEqual(run(find("ada").pipe(db)).exit, { ok: true, value: 3 });
  const recovered = find("").pipe(
    Fail.catchTag("Boom", () => -1),
    db,
  );
  assert.deepEqual(run(recovered).exit, { ok: true, value: -1 });
});

// Handlers that end the program they are around. That includes the fibers that were forked in it.

const Ask = effect("ask", { name: op<void, string>() });
const boom = new Error("boom");
const stopped = Ask.name.control(() => "stopped");
const throwing = Ask.name.handle((): never => {
  throw boom;
});

/** Work that takes 5ms to clean up. */
const guarded = <A, S extends Row>(name: string, k: Kyoot<A, S>) =>
  k.pipe(Kyoot.ensuring(() => Clock.sleep(5).flatMap(() => write(`${name} cleaned up`))));

test("a handler around a fork ends the program as if the fork wasn't there", () => {
  type Program = Kyoot<string, any>;
  const ways: Record<string, (k: Program) => Kyoot<unknown, any>> = {
    "with a value": stopped,
    "with a failure": Ask.name.control(() => Fail.fail(new Boom())),
    "by throwing": throwing,
  };
  const join = (k: Program): Program => Fiber.fork(k).flatMap(Fiber.join);
  const forks: Record<string, (k: Program) => Program> = {
    joined: join,
    "joined, two deep": (k) => join(join(k)),
    "not joined": (k) => Fiber.fork(k).flatMap(() => Clock.sleep(1_000).map(() => "never")),
    "one of several": (k) => Fiber.all([Clock.sleep(1_000), k]).map(() => "never"),
  };
  for (const [way, handler] of Object.entries(ways)) {
    const { exit } = run(handler(Ask.name()) as Kyoot<unknown>);
    for (const [fork, forked] of Object.entries(forks)) {
      const result = run(handler(forked(Ask.name())) as Kyoot<unknown>);
      assert.deepEqual([result.exit, result.now], [exit, 0], `${way}, ${fork}`);
    }
  }
});

test("then everything in it is cleaned up, from where it ended outwards", () => {
  const { value, log, now } = logged(
    Kyoot.gen(function* () {
      yield* Fiber.fork(guarded("bystander", Clock.sleep(1_000)));
      const inner = Fiber.fork(guarded("grandchild", Ask.name())).flatMap(Fiber.join);
      return yield* Fiber.join(yield* Fiber.fork(guarded("child", inner)));
    }).pipe((k) => guarded("main", k), stopped),
  );
  assert.equal(value, "stopped");
  const order = ["grandchild", "child", "main", "bystander"];
  assert.deepEqual([log, now], [order.map((name) => `${name} cleaned up`), 20]);
});

test("a fiber can't outlive a control that it was forked in, but it can outlive a handle", () => {
  const forkedIn = (handler: (k: Kyoot<Fiber<string>, any>) => Kyoot<Fiber<string>, any>) =>
    logged(
      Kyoot.gen(function* () {
        const child = guarded(
          "child",
          Clock.sleep(10).flatMap(() => Ask.name()),
        );
        const started = Fiber.fork(child).flatMap((f) => Clock.sleep(1).map(() => f));
        const f = yield* handler(started);
        yield* write("went on");
        return yield* Fiber.wait(f);
      }) as Kyoot<unknown, OpsOf<typeof write>>,
    );
  const controlled = forkedIn(Ask.name.control((_, resume) => resume("ada")));
  assert.deepEqual(
    [controlled.value, controlled.log],
    [interrupted, ["child cleaned up", "went on"]],
  );
  const handled = forkedIn(Ask.name.handle(() => "ada"));
  assert.deepEqual(handled.value, { ok: true, value: "ada" });
  assert.deepEqual(handled.log, ["went on", "child cleaned up"]);
  // There is no program left for this to end, so the error is the fiber's own.
  assert.deepEqual(forkedIn(throwing).value, {
    ok: false,
    cause: { _tag: "Defect", defect: boom },
  });
});

test("ending a program waits for the cleanup that is running in it", () => {
  /** Another fiber ends the program after 2ms, when this is cleaning up already. */
  const endedLate = <A, S extends Row>(main: Kyoot<A, S>) =>
    Fiber.fork(Clock.sleep(2).flatMap(() => Ask.name()))
      .flatMap(() => guarded("main", main))
      .flatMap(() => write("never"));
  const dies = Kyoot.defer((): never => {
    throw boom;
  });
  const fails = endedLate(Fail.fail("no"));
  const programs = {
    "a value": [endedLate(Kyoot.succeed(1)), { ok: true, value: "stopped" }],
    "an error": [endedLate(dies), { ok: false, cause: { _tag: "Defect", defect: boom } }],
    // Whoever catches this failure is outside the program, so it is on its way further already.
    "a failure": [fails, { ok: false, cause: { _tag: "Fail", error: "no" } }],
    // This one goes to whoever joins the fiber, and that is in the program.
    "a failure of a fiber": [Fiber.fork(fails).flatMap(Fiber.join), { ok: true, value: "stopped" }],
  } as const;
  for (const [name, [program, exit]] of Object.entries(programs)) {
    const { value, log, now } = logged((program as typeof fails).pipe(stopped, Fail.run));
    assert.deepEqual([value, log, now], [exit, ["main cleaned up"], 5], name);
  }
});

test("joining a fiber that ended the program doesn't get in the way of that", () => {
  const { value, log } = logged(
    Kyoot.gen(function* () {
      const f = yield* Fiber.fork(Ask.name());
      try {
        yield* Clock.sleep(1_000);
      } finally {
        yield* Fiber.join(f);
        yield* write("never");
      }
    }).pipe(stopped),
  );
  assert.deepEqual([value, log], ["stopped", []]);
});

test("a fiber that was interrupted doesn't end anything but itself", () => {
  const { value } = logged(
    Kyoot.gen(function* () {
      const f = yield* Fiber.fork(Clock.sleep(1_000).pipe(Kyoot.ensuring(() => Ask.name())));
      yield* Clock.sleep(1);
      yield* Fiber.interrupt(f);
      return yield* Fiber.wait(f);
    }).pipe(stopped),
  );
  assert.deepEqual(value, interrupted);
});

test("a fiber that stopped stays that way, even if another one ends its program right after", () => {
  const stops = (log: string[]) =>
    Kyoot.gen(function* () {
      const gone = yield* Fiber.fork(Clock.sleep(1));
      yield* Fiber.interrupt(gone);
      yield* Kyoot.gen(function* () {
        yield* Fiber.fork(Ask.name());
        yield* Fiber.join(gone);
      }).pipe(stopped);
      log.push("went on");
      yield* Clock.sleep(1_000);
    });
  const ends = new Set<string>();
  for (let seed = 0; seed < 200; seed++) {
    const log: string[] = [];
    const { exit } = Sim.run(stops(log), { seed });
    ends.add(Sim.showExit(exit));
    assert.deepEqual(log, exit.ok ? ["went on"] : [], `seed ${seed}`);

    const program = Kyoot.gen(function* () {
      const f = yield* Fiber.fork(stops([]));
      yield* Clock.sleep(1);
      yield* Fiber.interrupt(f);
    });
    assert.equal(Sim.run(program, { seed }).now, 1, `interrupted at once, seed ${seed}`);
  }
  assert.deepEqual([...ends].sort(), ["interrupted", "ok"]);
});

test("it is the nearest handler that ends its program, also if there are two of the same", () => {
  const between = Kyoot.catchDefect((error) => `caught ${(error as Error).message}`);
  const program = Fiber.fork(Ask.name()).flatMap(Fiber.join).pipe(throwing, between, throwing);
  assert.deepEqual(run(program).exit, { ok: true, value: "caught boom" });
});

// How fibers end.

test("join ends the way the fiber did, and wait tells how that was", () => {
  const oops = new Error("oops");
  const failing = Fail.fail(new Boom());
  const throwing = Fiber.yieldNow().flatMap(() => {
    throw oops;
  });
  const stopping = Fiber.fork(Clock.sleep(10)).flatMap((gone) =>
    Fiber.interrupt(gone).flatMap(() => Fiber.join(gone)),
  );
  type Body = Kyoot<unknown, RowOf<typeof failing | typeof throwing | typeof stopping>>;
  const ends: ReadonlyArray<readonly [Body, exit: unknown]> = [
    [Kyoot.succeed(1), { ok: true, value: 1 }],
    [failing, { ok: false, cause: { _tag: "Fail", error: new Boom() } }],
    [throwing, { ok: false, cause: { _tag: "Defect", defect: oops } }],
    [stopping, interrupted],
  ];
  for (const [body, exit] of ends) {
    assert.deepEqual(run(Fiber.fork(body).flatMap(Fiber.join)).exit, exit);
    assert.deepEqual(run(Fiber.fork(body).flatMap(Fiber.wait)).exit, { ok: true, value: exit });
  }
});

test("a fiber ends after the fibers it forked, which are interrupted", () => {
  const guarded = (name: string) =>
    write(`${name} up`)
      .flatMap(() => Clock.sleep(10_000))
      .pipe(Kyoot.ensuring(() => write(`${name} down`)));
  const { value, log, now } = logged(
    Kyoot.gen(function* () {
      const child = yield* Fiber.fork(
        Kyoot.gen(function* () {
          yield* Fiber.fork(Fiber.fork(guarded("grandchild")).flatMap(() => Clock.sleep(10_000)));
          yield* Fiber.fork(guarded("sibling"));
          yield* Clock.sleep(1);
          return "done";
        }),
      );
      const value = yield* Fiber.join(child);
      yield* write("joined");
      return value;
    }).map((value) => value),
    1,
  );
  assert.deepEqual([value, now, log.at(-1)], ["done", 1, "joined"]);
  assert.deepEqual([...log].sort(), [
    "grandchild down",
    "grandchild up",
    "joined",
    "sibling down",
    "sibling up",
  ]);
});

test("a fiber ends the way Fail.run would say, even if its cleanup fails or stops it", () => {
  const Stop = effect("stop", { now: op<void, never>() });
  const failing = <S extends Row>(cleanup: () => Kyoot<unknown, S>) =>
    Fail.fail("body").pipe(Kyoot.ensuring(cleanup));
  const twice = failing(() => Fail.fail("cleanup"));
  assert.deepEqual(run(twice).exit, Kyoot.runSync(Fail.run(twice)));
  const stopped = failing(() => Stop.now()).pipe(Stop.now.control(() => "stopped"));
  assert.deepEqual(run(stopped).exit, { ok: true, value: "stopped" });
});

// Interrupting.

test("interrupt waits for the cleanup, which can take its time", () => {
  const { value, log, now } = logged(
    Kyoot.gen(function* () {
      const f = yield* Fiber.fork(
        Kyoot.gen(function* () {
          try {
            yield* write("started");
            yield* Clock.sleep(60_000);
            yield* write("never");
          } finally {
            yield* Clock.sleep(5);
            yield* write("cleaned up");
          }
        }),
      );
      yield* Clock.sleep(1_000);
      yield* Fiber.interrupt(f);
      yield* write("interrupted");
      return yield* Fiber.wait(f);
    }),
  );
  assert.deepEqual(log, ["started", "cleaned up", "interrupted"]);
  assert.deepEqual([value, now], [interrupted, 1_005]);
});

const cleaning = (ms: number) => Clock.sleep(1_000).pipe(Kyoot.ensuring(() => Clock.sleep(ms)));

test("interrupting several fibers takes as long as the slowest", () => {
  const { value } = logged(
    Kyoot.gen(function* () {
      const fibers = [yield* Fiber.fork(cleaning(30)), yield* Fiber.fork(cleaning(20))];
      yield* Clock.sleep(1);
      yield* Fiber.interrupt(...fibers);
      return yield* Clock.now();
    }),
  );
  assert.equal(value, 31);
});

test("interrupting a fiber again, or after it has ended, changes nothing", () => {
  const { value, now } = logged(
    Kyoot.gen(function* () {
      const ended = yield* Fiber.fork(Kyoot.succeed("done"));
      const slow = yield* Fiber.fork(cleaning(10));
      yield* Clock.sleep(1);
      yield* Fiber.fork(Fiber.interrupt(ended, slow));
      yield* Fiber.interrupt(ended, slow);
      return [yield* Fiber.wait(ended), yield* Fiber.wait(slow)];
    }),
  );
  assert.deepEqual([value, now], [[{ ok: true, value: "done" }, interrupted], 11]);
});

test("a fiber that waits for another can be interrupted, and no longer cares how that ends", () => {
  const { value, log } = logged(
    Kyoot.gen(function* () {
      const slow = yield* Fiber.fork(Clock.sleep(50).map(() => "slow"));
      const waiter = yield* Fiber.fork(
        Fiber.join(slow).pipe(
          Kyoot.ensuring(function* () {
            yield* Clock.sleep(100);
            yield* write(`cleaned up at ${yield* Clock.now()}`);
          }),
        ),
      );
      yield* Clock.sleep(1);
      yield* Fiber.interrupt(waiter);
      return yield* Fiber.join(slow);
    }),
  );
  assert.deepEqual([value, log], ["slow", ["cleaned up at 101"]]);
});

test("a fiber can interrupt itself, and carries on if it was cleaning up already", () => {
  const interruptsItself = (inCleanup: boolean) =>
    logged(
      Kyoot.gen(function* () {
        const other = yield* Fiber.fork(cleaning(10));
        const fibers: Fiber<unknown>[] = [other];
        const stop = Clock.sleep(1).flatMap(() =>
          Fiber.interrupt(...fibers).flatMap(() => write("went on")),
        );
        const body = inCleanup ? Clock.sleep(0).pipe(Kyoot.ensuring(() => stop)) : stop;
        const self = yield* Fiber.fork(body.pipe(Kyoot.ensuring(() => write("cleaned up"))));
        fibers.push(self);
        return yield* Fiber.wait(self);
      }),
    );
  const stopped = interruptsItself(false);
  assert.deepEqual([stopped.value, stopped.log], [interrupted, ["cleaned up"]]);
  const cleanedUp = interruptsItself(true);
  assert.deepEqual([cleanedUp.value, cleanedUp.log], [interrupted, ["went on", "cleaned up"]]);
});

test("a fiber that is interrupted stays that way, whatever its cleanup does", () => {
  const sleeping = <R>(cleanup: () => R) => Clock.sleep(1_000).pipe(Kyoot.ensuring(cleanup));
  const broken = new Error("cleanup broke");
  const interrupt = <A, S extends Row>(body: Kyoot<A, S>) =>
    logged(
      Kyoot.gen(function* () {
        const gone = yield* Fiber.fork(Clock.sleep(1_000));
        yield* Fiber.interrupt(gone);
        const f = yield* Fiber.fork(body.flatMap(() => write("carried on")));
        yield* Clock.sleep(1);
        yield* Fiber.interrupt(f);
        return [yield* Fiber.wait(f), yield* Fiber.wait(gone)];
      }),
    );
  const failed = interrupt(Fail.run(sleeping(() => Fail.fail("cleanup failed"))));
  assert.deepEqual([failed.value[0], failed.log], [interrupted, []]);
  const threw = interrupt(
    sleeping(() => {
      throw broken;
    }),
  );
  const defect = { ok: false, cause: { _tag: "Defect", defect: broken } };
  assert.deepEqual([threw.value[0], threw.log], [defect, []]);
});

test("in cleanup, joining an interrupted fiber stops there, and waiting for it goes on", () => {
  const cleanup = (use: (gone: Fiber<void>) => Kyoot<unknown, any>) =>
    logged(
      Kyoot.gen(function* () {
        const gone = yield* Fiber.fork(
          Clock.sleep(1_000).pipe(Kyoot.ensuring(() => Clock.sleep(100))),
        );
        yield* Clock.sleep(1);
        const f = yield* Fiber.fork(
          Kyoot.gen(function* () {
            try {
              yield* Fiber.interrupt(gone);
            } finally {
              yield* write("cleaning up");
              yield* use(gone);
              yield* write("cleaned up");
            }
          }),
        );
        yield* Clock.sleep(1);
        yield* Fiber.interrupt(f);
      }) as Kyoot<void, RowOf<ReturnType<typeof write>>>,
    ).log;
  assert.deepEqual(cleanup(Fiber.join), ["cleaning up"]);
  assert.deepEqual(cleanup(Fiber.wait), ["cleaning up", "cleaned up"]);
});

test("a fiber whose cleanup joins an interrupted one is interrupted, and not just done", () => {
  const { value } = logged(
    Kyoot.gen(function* () {
      const gone = yield* Fiber.fork(Clock.sleep(1_000));
      yield* Fiber.interrupt(gone);
      const done = Kyoot.succeed("done").pipe(Kyoot.ensuring(() => Fiber.join(gone)));
      return yield* Fiber.wait(yield* Fiber.fork(done));
    }),
  );
  assert.deepEqual(value, interrupted);
});

test("an interrupt waits for all of the cleanup that is running, and for nothing else", () => {
  const cleanup = guarded("first", Clock.sleep(5)).flatMap(() => guarded("second", Clock.sleep(5)));
  const interruptedAt = (ms: number) =>
    logged(
      Kyoot.gen(function* () {
        const body = Kyoot.succeed(1).pipe(Kyoot.ensuring(() => cleanup));
        const f = yield* Fiber.fork(body.flatMap(() => Clock.sleep(1_000)));
        yield* Clock.sleep(ms);
        yield* Fiber.interrupt(f);
        return [yield* Fiber.wait(f), yield* Clock.now()];
      }),
    );
  const log = ["first cleaned up", "second cleaned up"];
  // This is in the cleanup of a part of the cleanup.
  const during = interruptedAt(7);
  assert.deepEqual([during.value, during.log], [[interrupted, 20], log]);
  const after = interruptedAt(25);
  assert.deepEqual([after.value, after.log], [[interrupted, 25], log]);
});

test("cleanup that is already running finishes before an interrupt", () => {
  const release = function* () {
    yield* write("release");
    yield* Clock.sleep(10);
    yield* write("released");
  };
  const ways = {
    "after the work": Clock.sleep(5).pipe(Kyoot.ensuring(release)),
    "after a failure": Fail.fail("body").pipe(Kyoot.ensuring(release)),
    "in a finally, after a failure": Kyoot.gen(function* () {
      try {
        yield* Fail.fail("body");
      } finally {
        yield* release();
      }
    }),
  };
  type Way = Kyoot<unknown, RowOf<(typeof ways)[keyof typeof ways]>>;
  for (const [name, work] of Object.entries<Way>(ways)) {
    const program = Fiber.timeout(
      8,
      Fail.run(work)
        .flatMap(() => write("carried on"))
        .pipe(Kyoot.ensuring(() => write("outer"))),
    );
    const { value, log } = logged(Fail.run(program));
    assert.ok(!value.ok && value.cause._tag === "Fail" && value.cause.error instanceof Timeout);
    assert.deepEqual(log, ["release", "released", "outer"], name);
  }
});

// Several at once.

test("all collects the values in order, and runs as many at a time as it may", () => {
  const program = (concurrency?: number) =>
    Fiber.all(
      [30, 10, 20].map((ms) => Clock.sleep(ms).map(() => ms)),
      concurrency === undefined ? {} : { concurrency },
    );
  for (const [concurrency, now] of [
    [undefined, 30],
    [2, 30],
    [1, 60],
    [0, 60],
    [Number.NaN, 60],
    [1.5, 60],
  ] as const) {
    const result = run(program(concurrency));
    assert.deepEqual([result.exit, result.now], [{ ok: true, value: [30, 10, 20] }, now]);
  }
  assert.deepEqual(run(Fiber.all([])).exit, { ok: true, value: [] });
});

test("all ends with the first that doesn't have a value, and stops the others", () => {
  const { value, log, now } = logged(
    Fiber.all([
      Clock.sleep(100).pipe(Kyoot.ensuring(() => write("stopped"))),
      Clock.sleep(10).flatMap(() => Fail.fail(new Boom())),
    ]).pipe(Fail.run),
  );
  assert.deepEqual(value, { ok: false, cause: { _tag: "Fail", error: new Boom() } });
  assert.deepEqual([log, now], [["stopped"], 10]);
});

test("race ends the way the first one does, and stops the others", () => {
  const slow = Clock.sleep(100).pipe(Kyoot.ensuring(() => write("stopped")));
  const won = logged(Fiber.race([slow, Clock.sleep(10).map(() => "won")]));
  assert.deepEqual([won.value, won.log, won.now], ["won", ["stopped"], 10]);
  const lost = logged(Fail.run(Fiber.race([slow, Fail.fail(new Boom())])));
  assert.deepEqual(lost.value, { ok: false, cause: { _tag: "Fail", error: new Boom() } });
});

test("timeout gives the program some time, and then stops it", () => {
  const work = Clock.sleep(100)
    .map(() => "done")
    .pipe(Kyoot.ensuring(() => write("cleaned up")));
  const inTime = logged(Fail.run(Fiber.timeout(5_000, work)));
  assert.deepEqual([inTime.value, inTime.now], [{ ok: true, value: "done" }, 100]);
  const late = logged(
    Fiber.timeout(50, work).pipe(Fail.catchTag("Timeout", ({ ms }) => `not within ${ms}ms`)),
  );
  assert.equal(late.value, "not within 50ms");
  assert.deepEqual([late.log, late.now], [["cleaned up"], 50]);
});

test("yieldNow lets other fibers go first", () => {
  const steps = (name: string) =>
    Kyoot.gen(function* () {
      for (let i = 0; i < 3; i++) {
        yield* write(name);
        yield* Fiber.yieldNow();
      }
    });
  const program = Fiber.all([steps("a"), steps("b")]).pipe(collect(write));
  const orders = Array.from({ length: 20 }, (_, seed) => {
    const { exit } = Sim.run(program, { seed });
    return exit.ok && exit.value[1].join("");
  });
  assert.ok(orders.includes("ababab"), `only ${[...new Set(orders)]}`);
});

test("a fiber only means something in the run that forked it", () => {
  const { exit } = Sim.run(Fiber.fork(Kyoot.succeed(1)), { seed: 0 });
  assert.ok(exit.ok);
  for (const stranger of [exit.value, undefined as unknown as Fiber<number>]) {
    const program = Fiber.fork(Kyoot.succeed(2)).flatMap(() => Fiber.join(stranger));
    assert.match(Sim.showExit(run(program).exit), /^defect sim: not a fiber of this run/);
  }
});
