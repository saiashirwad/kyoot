import assert from "node:assert/strict";
import { test } from "node:test";
import * as Layers from "../examples/layers.ts";
import {
  Clock,
  effect,
  Fail,
  Fiber,
  Kyoot,
  op,
  Random,
  type Resume,
  type Row,
} from "../src/index.ts";
import * as Sim from "../src/sim/index.ts";
import { collect, makeVar, Resource } from "./support.ts";

const { ask: Ask, fetch: Fetch } = effect("test", {
  ask: op<string, number>(),
  fetch: op<string, string>(),
});
const Log = effect("log", { write: op<string>() });
const Count = makeVar<number>()("count");

test("map keeps a returned Kyoot as a value", () => {
  const nested = Kyoot.runSync(Kyoot.succeed(1).map((x) => Kyoot.succeed(x + 1)));
  assert.equal(Kyoot.runSync(nested), 2);
});

test("flatMap sequences a returned Kyoot", () => {
  const n = Kyoot.runSync(Kyoot.succeed(1).flatMap((x) => Kyoot.succeed(x + 1)));
  assert.equal(n, 2);
});

test("map chains are trampolined: 100k maps, no stack overflow", () => {
  let k = Kyoot.succeed(0);
  for (let i = 0; i < 100_000; i++) k = k.map((x) => x + 1);
  assert.equal(Kyoot.runSync(k), 100_000);
});

test("pipe threads the computation through functions", () => {
  const n = Kyoot.succeed(2).pipe(
    (k) => k.map((x) => x + 1),
    (k) => k.map((x) => x * 10),
    Kyoot.runSync,
  );
  assert.equal(n, 30);
});

test("gen: yield* plain values and sub-computations", () => {
  const prog = Kyoot.gen(function* () {
    const a = yield* Kyoot.succeed(1);
    const b = yield* Kyoot.gen(function* () {
      return 2;
    });
    return a + b;
  });
  assert.equal(Kyoot.runSync(prog), 3);
});

test("gen isolates repeated, nested, and separate runs", () => {
  const shared = Kyoot.succeed(2);
  const nested = Kyoot.gen(function* () {
    return yield* shared;
  });
  const program = Kyoot.gen(function* () {
    return [yield* shared, yield* nested, yield* shared];
  });

  assert.deepEqual(Kyoot.runSync(program), [2, 2, 2]);
  assert.deepEqual(Kyoot.runSync(program), [2, 2, 2]);
});

test("gen keeps direct yield resumption unchanged", () => {
  const program = Kyoot.gen(function* () {
    return yield Kyoot.succeed(3);
  });

  assert.equal(Kyoot.runSync(program), 3);
});

test("gen with an effect, handled", () => {
  const prog = Kyoot.gen(function* () {
    yield* Count.set(5);
    const v = yield* Count.get();
    return v * 2;
  }).pipe(Count.run(0));
  assert.deepEqual(Kyoot.runSync(prog), [10, 5]);
});

test("a throw inside map is a defect and surfaces at the edge as-is", () => {
  const boom = new Error("boom");
  const k = Kyoot.succeed(1).map(() => {
    throw boom;
  });
  assert.throws(
    () => Kyoot.runSync(k),
    (e) => e === boom,
  );
});

test("a throw inside a gen body is a defect", () => {
  const boom = new Error("boom");
  const k = Kyoot.gen(function* () {
    yield* Kyoot.succeed(1);
    throw boom;
  });
  assert.throws(
    () => Kyoot.runSync(k),
    (e) => e === boom,
  );
});

test("a callback that returns no program raises, instead of hanging or ending the run", () => {
  const events: string[] = [];
  for (const value of [undefined, null, 5, "text"]) {
    const k = Kyoot.succeed(1)
      .flatMap((() => value) as never)
      .pipe(Kyoot.ensuring(() => events.push("cleanup")));
    assert.throws(() => Kyoot.runSync(k as never), {
      name: "TypeError",
      message: `expected a Kyoot program, got ${value}`,
    });
  }
  assert.equal(events.length, 4);

  const yields = Kyoot.gen(function* () {
    try {
      yield 5 as never;
    } catch (error) {
      return (error as Error).message;
    }
  });
  assert.equal(Kyoot.runSync(yields), "expected a Kyoot program, got 5");
});

test("runSync on an unhandled effect fails loudly at runtime", () => {
  assert.throws(() => Kyoot.runSync(Ask("n") as never), /unhandled effect 'test\/ask'/);
});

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
  const program = Ask("q");
  const answers = [
    Ask.handle((q) => q.length),
    Ask.handle((q) => Fetch(q).map((s) => s.length)),
    Ask.handle(function* (q) {
      return (yield* Fetch(q)).length;
    }),
  ];
  for (const answer of answers) {
    assert.equal(
      program.pipe(
        answer,
        Fetch.handle((s) => s),
        Kyoot.runSync,
      ),
      1,
    );
  }
});

test("an answer that is itself a program is delivered, not run", () => {
  const { plan: Plan } = effect("test", { plan: op<void, Kyoot<number>>() });
  const planned = Plan().pipe(Plan.handle(() => Kyoot.succeed(Kyoot.succeed(5))));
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

test("a throw in a handler is a defect, raised where the handler is installed", () => {
  const boom = new Error("boom");
  const die = (): never => {
    throw boom;
  };
  for (const dying of [Ask.handle(die), Ask.control(die)]) {
    const events: string[] = [];
    const program = Kyoot.gen(function* () {
      try {
        yield* Ask("n");
      } catch {
        events.push("the op's own catch");
      } finally {
        events.push("finally");
      }
    });
    const caught = program.pipe(
      dying,
      Kyoot.catchDefect((defect) => defect === boom),
    );
    assert.equal(Kyoot.runSync(caught), true);
    assert.deepEqual(events, ["finally"]);
  }
});

test("a declared failure lands at the op, where the program can catch it", () => {
  const Balance = effect("balance", { set: op<number, void, "negative">() });
  const program = Kyoot.gen(function* () {
    yield* Balance.set(5);
    return yield* Balance.set(-1).pipe(Fail.catchAll((error) => `refused: ${error}`));
  });
  const set: number[] = [];
  const store = Balance.set.handle((value) => {
    set.push(value);
  });
  const guard = Balance.set.handle((value) =>
    value < 0 ? Fail.fail("negative" as const) : Balance.set(value),
  );
  assert.equal(program.pipe(guard, store, Fail.orThrow, Kyoot.runSync), "refused: negative");
  assert.deepEqual(set, [5]);
});

// Layers: an op performed inside its own handler goes to the next handler out.

test("layers each see an op once, innermost first", () => {
  const seen: string[] = [];
  const tag = (name: string) =>
    Fetch.handle((url) => {
      seen.push(name);
      return Fetch(`${url}>${name}`);
    });
  const layered = Fetch("q").pipe(tag("inner"), tag("middle"), tag("outer"));
  assert.equal(
    layered.pipe(
      Fetch.handle((url) => url),
      Kyoot.runSync,
    ),
    "q>inner>middle>outer",
  );
  assert.deepEqual(seen, ["inner", "middle", "outer"]);
});

test("layers example: a cache answers what it can, and starts empty on every run", () => {
  const log: string[] = [];
  const store = Layers.inMemory(new Map([["visits", 41]]));
  const program = Layers.visit.pipe(Layers.cached, Layers.logged(log), store);
  assert.equal(Kyoot.runSync(program), 42);
  assert.equal(Kyoot.runSync(program), 43);
  assert.deepEqual(log, ["get visits", "get visits"]);
});

test("a layer can change what comes back, and a failure can be seen on its way out", () => {
  const shouting = Fetch.handle((url) => Fetch(url).map((s) => s.toUpperCase()));
  assert.equal(
    Fetch("ada").pipe(
      shouting,
      Fetch.handle((s) => s),
      Kyoot.runSync,
    ),
    "ADA",
  );

  const tapped = Fail.fail("boom").pipe(
    Fail.catchAll(function* (error) {
      yield* Log.write(error);
      return yield* Fail.fail(`${error}!`);
    }),
    Fail.run,
    collect(Log.write.handle),
  );
  const boom = { ok: false, cause: { _tag: "Fail", error: "boom!" } };
  assert.deepEqual(Kyoot.runSync(tapped), [boom, ["boom"]]);
});

test("a handler's own effects go outward, past the handlers the program keeps to itself", () => {
  const seen: string[] = [];
  const log = (name: string) =>
    Log.write.handle((line) => {
      seen.push(`${name}: ${line}`);
    });
  const traced = Fetch.handle(function* (url) {
    yield* Log.write(`fetching ${url}`);
    return url;
  });
  Fetch("a").pipe(log("inner"), traced, log("outer"), Kyoot.runSync);
  assert.deepEqual(seen, ["outer: fetching a"]);
});

// Control: deciding whether the program goes on.

test("control ends the program if it doesn't resume", () => {
  const program = Kyoot.gen(function* () {
    yield* Ask("n");
    return "unreachable";
  }).map(() => "also unreachable");
  assert.equal(
    program.pipe(
      Ask.control(() => "short"),
      Kyoot.runSync,
    ),
    "short",
  );
});

test("resuming ends the handler's program: code after a resume never runs", () => {
  const program = Ask("n").map((n) => n * 10);
  const twice = Ask.control((_, resume) => resume(1).flatMap(() => resume(2)));
  assert.equal(program.pipe(twice, Kyoot.runSync), 10);
});

test("a resume can be used later, but only while its op is waiting", () => {
  const twice = Kyoot.gen(function* () {
    return [yield* Ask("first"), yield* Ask("second")];
  });
  let calls = 0;
  const counting = Ask.control((_, resume) => Kyoot.succeed(++calls).flatMap(resume));
  assert.deepEqual(twice.pipe(counting, Kyoot.runSync), [1, 2]);

  const stale = /resume used outside the operation it answers/;
  type Saved = { readonly resume: Resume<number>; readonly token: Kyoot<never> };
  const uses: ReadonlyArray<(saved: Saved) => Kyoot<never>> = [
    ({ resume }) => resume(99),
    ({ resume }) => resume.with(Kyoot.succeed(99)),
    ({ token }) => token,
  ];
  for (const use of uses) {
    let saved: Saved | undefined;
    const reusing = Ask.control((_, resume) => {
      if (saved !== undefined) return use(saved);
      saved = { resume, token: resume(1) };
      return saved.token;
    });
    assert.throws(() => twice.pipe(reusing, Kyoot.runSync), stale);

    let dropped: Saved | undefined;
    const dropping = Ask.control((_, resume) => {
      dropped = { resume, token: resume(1) };
      return "dropped";
    });
    assert.equal(Ask("n").pipe(dropping, Kyoot.runSync), "dropped");
    assert.throws(() => Kyoot.runSync(use(dropped!)), stale);
  }
});

test("resume.with runs its program at the op, so a throw lands there too", () => {
  const events: string[] = [];
  const program = Kyoot.gen(function* () {
    try {
      return yield* Ask("not a number");
    } catch (error) {
      events.push((error as Error).message);
      return -1;
    }
  });
  const parse = Ask.control((s, resume) =>
    resume.with(
      Kyoot.defer(() => {
        if (Number.isNaN(Number(s))) throw new Error(`bad number: ${s}`);
        return Number(s);
      }),
    ),
  );
  assert.equal(program.pipe(parse, Kyoot.runSync), -1);
  assert.deepEqual(events, ["bad number: not a number"]);
  assert.equal(Ask("42").pipe(parse, Kyoot.runSync), 42);
});

test("an op that passes a handler inside the program comes back to where it was performed", () => {
  const inner = Fetch("url").pipe(Ask.handle(() => 0));
  const program = Kyoot.gen(function* () {
    return `${yield* inner} continued`;
  });
  assert.equal(
    program.pipe(
      Fetch.handle(() => "handled"),
      Kyoot.runSync,
    ),
    "handled continued",
  );
});

// Building on the rest.

test("defer gives every run its own state", () => {
  const { ping: Ping } = effect("test", { ping: op<void, number>() });
  const counter = <A, S extends Row>(k: Kyoot<A, S>) =>
    Kyoot.defer(() => {
      let n = 0;
      return k.pipe(Ping.handle(() => ++n));
    });
  const program = Kyoot.gen(function* () {
    return [yield* Ping(), yield* Ping()];
  }).pipe(counter);
  assert.deepEqual(Kyoot.runSync(program), [1, 2]);
  assert.deepEqual(Kyoot.runSync(program), [1, 2]);
});

test("a resource is opened where it is acquired, and closed when its scope ends", () => {
  const program = Kyoot.gen(function* () {
    const conn = yield* Resource.acquire(Fetch("db"), (c) => Log.write(`close ${c}`));
    const value = yield* Fetch(conn);
    if (value === "bad") yield* Fail.fail("boom");
    return value;
  });
  const [value, log] = program.pipe(
    Fetch.handle(function* (url) {
      yield* Log.write(`fetch ${url}`);
      return url === "db" ? "conn" : "bad";
    }),
    Resource.run,
    Fail.catchAll(function* (error: string) {
      yield* Log.write(`caught ${error}`);
      return "recovered";
    }),
    collect(Log.write.handle),
    Kyoot.runSync,
  );
  assert.equal(value, "recovered");
  assert.deepEqual(log, ["fetch db", "fetch conn", "close conn", "caught boom"]);
});
