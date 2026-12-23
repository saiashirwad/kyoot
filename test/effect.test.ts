import assert from "node:assert/strict";
import { test } from "node:test";
import * as Layers from "../examples/layers.ts";
import { Clock, effect, Fail, Fiber, Kyoot, op, Random, type Resume } from "../src/index.ts";
import * as Sim from "../src/sim/index.ts";
import { collect, Resource } from "./support.ts";

const Web = effect("web", { fetch: op<string, string>(), size: op<string, number>() });
const Log = effect("log", { write: op<string>() });

// Declaring and handling.

test("a group handles its ops, and leaves out the ones it isn't given", () => {
  const Store = effect("store", {
    get: op<string, number>(),
    set: op<{ key: string; value: number }>(),
    size: op<void, number>(),
  });
  const program = Kyoot.gen(function* () {
    yield* Store.set({ key: "a", value: 2 });
    return [yield* Store.get("a"), yield* Store.get("b"), yield* Store.size()];
  });

  const map = new Map<string, number>();
  const partly = program.pipe(
    Store.handle({
      get: (key) => map.get(key) ?? 0,
      set: ({ key, value }) => {
        map.set(key, value);
      },
    }),
  );
  assert.throws(() => Kyoot.runSync(partly as never), /unhandled effect 'store\/size'/);
  assert.deepEqual(
    partly.pipe(
      Store.size.handle(() => map.size),
      Kyoot.runSync,
    ),
    [2, 0, 1],
  );

  class MapStore {
    private readonly map = new Map<string, number>();
    get(key: string) {
      return this.map.get(key) ?? -1;
    }
    set({ key, value }: { key: string; value: number }) {
      this.map.set(key, value);
    }
    size() {
      return this.map.size;
    }
  }
  assert.deepEqual(program.pipe(Store.handle(new MapStore()), Kyoot.runSync), [2, -1, 1]);
});

test("the name is the identity: declaring an effect again gives the same effect", () => {
  const declare = () => effect("cell", { read: op<void, number>() });
  const program = Kyoot.gen(function* () {
    return (yield* declare().read()) + (yield* declare().read());
  });
  assert.equal(program.pipe(declare().handle({ read: () => 21 }), Kyoot.runSync), 42);
});

test("a callback may return the answer, a program, or a generator", () => {
  const { fetch, size } = Web;
  const answers = [
    size.handle((url) => url.length),
    size.handle((url) => fetch(url).map((page) => page.length)),
    size.handle(function* (url) {
      return (yield* fetch(url)).length;
    }),
  ];
  for (const answer of answers) {
    assert.equal(
      size("ada").pipe(
        answer,
        fetch.handle((url) => url),
        Kyoot.runSync,
      ),
      3,
    );
  }
});

test("an answer that is itself a program is delivered, not run", () => {
  const { make } = effect("plan", { make: op<void, Kyoot<number>>() });
  const planned = make().pipe(make.handle(() => Kyoot.succeed(Kyoot.succeed(5))));
  assert.equal(Kyoot.runSync(Kyoot.runSync(planned)), 5);
});

test("the built-in effects are handled like any other", () => {
  const program = Kyoot.gen(function* () {
    yield* Clock.sleep(1_000);
    return [yield* Random.int(6), yield* Clock.now()];
  });
  let now = 0;
  const clock = Clock.handle({
    sleep: (ms) => {
      now += ms;
    },
    now: () => now,
  });
  const loaded = Random.next.handle(() => 0.5);
  assert.deepEqual(program.pipe(clock, loaded, Kyoot.runSync), [3, 1_000]);

  const capped = Clock.sleep.handle((ms) => Clock.sleep(Math.min(ms, 1)));
  assert.equal(Sim.run(Clock.sleep(10_000).pipe(capped), { seed: 0 }).now, 1);

  const step = Kyoot.step(Fiber.fork(Kyoot.succeed(1)));
  assert.equal(!step.done && step.key, "fiber/fork");
});

test("an error in a handler comes from the handler, not from the op", () => {
  const boom = new Error("boom");
  const die = (): never => {
    throw boom;
  };
  for (const dying of [Web.fetch.handle(die), Web.fetch.control(die)]) {
    const log: string[] = [];
    const program = Kyoot.gen(function* () {
      try {
        yield* Web.fetch("a");
      } catch {
        log.push("caught at the op");
      } finally {
        log.push("cleaned up");
      }
    }).pipe(
      dying,
      Kyoot.catchDefect((defect) => defect),
    );
    assert.equal(Kyoot.runSync(program), boom);
    assert.deepEqual(log, ["cleaned up"]);
  }
});

test("a declared failure lands at the op, where the program can catch it", () => {
  const Balance = effect("balance", { set: op<number, void, "negative">() });
  const program = Kyoot.gen(function* () {
    yield* Balance.set(5);
    return yield* Balance.set(-1).pipe(Fail.catchAll((error) => `refused: ${error}`));
  });
  const guard = Balance.set.handle((value) =>
    value < 0 ? Fail.fail("negative" as const) : Balance.set(value),
  );
  assert.deepEqual(program.pipe(guard, collect(Balance.set), Fail.orThrow, Kyoot.runSync), [
    "refused: negative",
    [5],
  ]);
});

// Which handler an op goes to.

const { is: who } = effect("who", { is: op<void, string>() });
const named = (name: string) => who.handle(() => name);
const Relay = effect("relay", { left: op<void, string>(), right: op<void, string>() });

test("an op goes to the nearest handler around it", () => {
  const program = Kyoot.gen(function* () {
    const inside = yield* who().pipe(named("inside"));
    const failed = yield* who().pipe(
      (k) => k.flatMap((name) => Fail.fail(`${name} failed`)),
      named("one that"),
      Fail.catchAll((error) => error),
    );
    const past = yield* who().pipe(Web.fetch.handle((url) => url));
    return [inside, failed, past, yield* who()];
  }).pipe(named("nearest"), named("too far"));
  assert.deepEqual(Kyoot.runSync(program), ["inside", "one that failed", "nearest", "nearest"]);
});

test("an op that a handler performs goes to the nearest handler around that handler", () => {
  const program = Kyoot.gen(function* () {
    return [yield* Relay.left(), yield* who()];
  }).pipe(
    named("inside"),
    Relay.left.handle(() => Relay.right()),
    named("in between"),
    Relay.right.handle(function* () {
      return `${yield* who().pipe(named("its own"))}, then ${yield* who()}`;
    }),
    named("outside"),
  );
  assert.deepEqual(Kyoot.runSync(program), ["its own, then outside", "inside"]);
});

test("a handler that performs its own op reaches the next one out, so handlers are layers", () => {
  const via = (name: string) => Web.fetch.handle((url) => Web.fetch(`${url} > ${name}`));
  const shout = Web.fetch.handle((url) => Web.fetch(url).map((page) => page.toUpperCase()));
  const page = Relay.left().pipe(
    via("hidden"),
    Relay.left.handle(() => Web.fetch("url")),
    via("cache"),
    shout,
    via("proxy"),
    Web.fetch.handle((url) => url),
  );
  assert.equal(Kyoot.runSync(page), "URL > CACHE > PROXY");
});

test("a group is one handler: its ops don't reach each other from inside it", () => {
  const program = Kyoot.gen(function* () {
    return [yield* Relay.left(), yield* Relay.right()];
  }).pipe(
    Relay.handle({ left: () => Relay.right(), right: () => Relay.left() }),
    Relay.handle({ left: () => "outer left", right: () => "outer right" }),
  );
  assert.deepEqual(Kyoot.runSync(program), ["outer right", "outer left"]);
});

test("the example: a cache answers what it can, and starts empty on every run", () => {
  const log: string[] = [];
  const store = Layers.inMemory(new Map([["visits", 41]]));
  const program = Layers.visit.pipe(Layers.cached, Layers.logged(log), store);
  assert.equal(Kyoot.runSync(program), 42);
  assert.equal(Kyoot.runSync(program), 43);
  assert.deepEqual(log, ["get visits", "get visits"]);
});

// Control: deciding whether the program goes on.

const { roll } = effect("dice", { roll: op<string, number>() });
const stale = /resume used outside the operation it answers/;

test("control ends the program, unless it resumes", () => {
  const program = roll("d6").map((n) => n * 10);
  const run = <R>(f: (sides: string, resume: Resume<number>) => R) =>
    Kyoot.runSync(program.pipe(roll.control(f)) as Kyoot<unknown>);
  assert.equal(
    run((sides) => `no ${sides}`),
    "no d6",
  );
  assert.equal(
    run((_, resume) => resume(4)),
    40,
  );
  assert.equal(
    run((_, resume) => Kyoot.succeed(5).flatMap(resume)),
    50,
  );
  assert.equal(
    run((_, resume) => resume(6).flatMap(() => resume(1))),
    60,
    "what comes after a resume never runs",
  );
});

test("a resume works only while its op is waiting", () => {
  const program = Kyoot.gen(function* () {
    return [yield* roll("d6"), yield* roll("d20")];
  });
  type Saved = { readonly resume: Resume<number>; readonly resumed: Kyoot<never> };
  const uses: ReadonlyArray<(saved: Saved) => Kyoot<never>> = [
    ({ resume }) => resume(99),
    ({ resume }) => resume.with(Kyoot.succeed(99)),
    ({ resumed }) => resumed,
  ];
  for (const use of uses) {
    let saved: Saved | undefined;
    const again = roll.control((_, resume) => {
      if (saved !== undefined) return use(saved);
      saved = { resume, resumed: resume(1) };
      return saved.resumed;
    });
    assert.throws(() => Kyoot.runSync(program.pipe(again)), stale);

    let dropped: Saved | undefined;
    const drop = roll.control((_, resume) => {
      dropped = { resume, resumed: resume(1) };
      return "dropped";
    });
    assert.equal(Kyoot.runSync(program.pipe(drop)), "dropped");
    assert.throws(() => Kyoot.runSync(use(dropped!)), stale);
  }
});

test("resume.with runs its program at the op, so that is where it can throw", () => {
  const program = Kyoot.gen(function* () {
    try {
      return yield* roll("d0");
    } catch (error) {
      return error;
    }
  });
  const boom = new Error("no such dice");
  const throwing = Kyoot.defer((): never => {
    throw boom;
  });
  assert.equal(
    program.pipe(
      roll.control((_, resume) => resume.with(throwing)),
      Kyoot.runSync,
    ),
    boom,
  );
  const loaded = Kyoot.succeed(6);
  assert.equal(
    program.pipe(
      roll.control((_, resume) => resume.with(loaded)),
      Kyoot.runSync,
    ),
    6,
  );
});

test("a resource is opened where it is acquired, and closed when its scope ends", () => {
  const program = Kyoot.gen(function* () {
    const conn = yield* Resource.acquire(Web.fetch("db"), (c) => Log.write(`close ${c}`));
    yield* Fail.fail(`no answer from ${yield* Web.fetch(conn)}`);
  }).pipe(
    Web.fetch.handle(function* (url) {
      yield* Log.write(`fetch ${url}`);
      return `the ${url}`;
    }),
    Resource.run,
    Fail.catchAll((error: string) => Log.write(error)),
    collect(Log.write),
  );
  const [, log] = Kyoot.runSync(program);
  assert.deepEqual(log, ["fetch db", "fetch the db", "close the db", "no answer from the the db"]);
});
