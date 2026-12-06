import assert from "node:assert/strict";
import { test } from "node:test";
import { makeHandler, makeOp, op, succeed } from "../src/core.ts";
import { effect, Kyoot, service } from "../src/index.ts";
import * as Emit from "../src/effects/emit.ts";
import * as Env from "../src/effects/env.ts";
import * as Fail from "../src/effects/fail.ts";
import * as Log from "../src/effects/log.ts";
import * as Random from "../src/effects/random.ts";
import * as Resource from "../src/effects/resource.ts";
import * as Var from "../src/effects/var.ts";
import type { Op, Row } from "../src/index.ts";
import * as Async from "../src/async/index.ts";
import * as Clock from "../src/async/clock.ts";
import * as Fiber from "../src/async/fiber.ts";

const Count = Var.tag<number>()("Count");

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
    const v = yield* Count.get;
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

test("runSync on an unhandled effect fails loudly at runtime", () => {
  const k = makeOp("nope", undefined);
  assert.throws(
    () => Kyoot.runSync(k as never),
    (e: unknown) => e instanceof Error && e.message.includes("unhandled effect 'nope'"),
  );
});

test("a continuation dropped by its handler cannot be resumed later", () => {
  const Ask = effect<string, number>()("ask");
  let saved: ((n: number) => Kyoot<never>) | undefined;
  const k = Kyoot.gen(function* () {
    return yield* Ask("n");
  }).pipe(
    Ask.control((_p, resume) => {
      saved = resume;
      return Kyoot.succeed("dropped");
    }),
  );
  assert.equal(Kyoot.runSync(k), "dropped");
  assert.throws(
    () => Kyoot.runSync(saved!(1) as never),
    /resume used outside the operation it answers/,
  );
});

test("a resume token discarded by its handler cannot be run later", () => {
  const Ask = effect<string, number>()("ask");
  let token: Kyoot<never> | undefined;
  const k = Kyoot.gen(function* () {
    return yield* Ask("n");
  }).pipe(
    Ask.control((_p, resume) => {
      token = resume(1) as Kyoot<never>;
      return Kyoot.succeed("discarded");
    }),
  );
  assert.equal(Kyoot.runSync(k), "discarded");
  assert.throws(() => Kyoot.runSync(token!), /resume used outside the operation it answers/);
});

test("resuming ends the handler's program: code after a resume never runs", () => {
  const k = makeHandler(
    "myfx",
    Kyoot.gen(function* () {
      const v = yield* op<number>()("myfx", undefined);
      return v * 10;
    }),
    (_p, resume) => {
      const first = resume(1);
      return first.flatMap(() => resume(2));
    },
  );
  assert.equal(Kyoot.runSync(k as never), 10);
});

test("a resume saved from one operation cannot answer a later operation", () => {
  const Ask = effect<string, number>()("ask");
  let saved: ((n: number) => Kyoot<never>) | undefined;
  let calls = 0;
  const k = Kyoot.gen(function* () {
    return [yield* Ask("first"), yield* Ask("second")];
  }).pipe(
    Ask.control((_p, resume) => {
      if (++calls === 1) {
        saved = resume;
        return resume(1);
      }
      return saved!(99);
    }),
  );
  assert.throws(() => Kyoot.runSync(k), /resume used outside the operation it answers/);
});

test("a resume.with saved from one operation cannot answer a later operation", () => {
  const Ask = effect<string, number>()("ask");
  let saved: { with: (k: Kyoot<number>) => Kyoot<never> } | undefined;
  let calls = 0;
  const k = Kyoot.gen(function* () {
    return [yield* Ask("first"), yield* Ask("second")];
  }).pipe(
    Ask.control((_p, resume) => {
      if (++calls === 1) {
        saved = resume;
        return resume(1);
      }
      return saved!.with(Kyoot.succeed(99));
    }),
  );
  assert.throws(() => Kyoot.runSync(k), /resume used outside the operation it answers/);
});

test("a resume token saved from one operation cannot answer a later operation", () => {
  const Ask = effect<string, number>()("ask");
  let token: Kyoot<never> | undefined;
  let calls = 0;
  const k = Kyoot.gen(function* () {
    return [yield* Ask("first"), yield* Ask("second")];
  }).pipe(
    Ask.control((_p, resume) => {
      if (++calls === 1) {
        token = resume(1);
        return token;
      }
      return token!;
    }),
  );
  assert.throws(() => Kyoot.runSync(k), /resume used outside the operation it answers/);
});

test("a resume.with token saved from one operation cannot answer a later operation", () => {
  const Ask = effect<string, number>()("ask");
  let token: Kyoot<never> | undefined;
  let calls = 0;
  const k = Kyoot.gen(function* () {
    return [yield* Ask("first"), yield* Ask("second")];
  }).pipe(
    Ask.control((_p, resume) => {
      if (++calls === 1) {
        token = resume.with(Kyoot.succeed(1));
        return token;
      }
      return token!;
    }),
  );
  assert.throws(() => Kyoot.runSync(k), /resume used outside the operation it answers/);
});

test("a continuation held past its op still answers that op", () => {
  const Ask = effect<string, number>()("ask");
  let calls = 0;
  const k = Kyoot.gen(function* () {
    return [yield* Ask("a"), yield* Ask("b")];
  }).pipe(Ask.control((_p, resume) => Kyoot.succeed(++calls).flatMap((n) => resume(n))));
  assert.deepEqual(Kyoot.runSync(k), [1, 2]);
});

test("a handler that resumes zero times short-circuits", () => {
  const k = makeHandler(
    "myfx",
    Kyoot.gen(function* () {
      yield* makeOp("myfx", undefined);
      return "unreachable";
    }).map(() => "also unreachable"),
    () => succeed("short"),
  );
  assert.equal(Kyoot.runSync(k as never), "short");
});

test("an op escaping a yielded handler node keeps the outer continuation", () => {
  const inner = makeHandler("inner", op<string>()("outer", undefined), () => succeed("nope"));
  const prog = Kyoot.gen(function* () {
    const v = yield* inner;
    return `${v} continued`;
  });
  const k = makeHandler("outer", prog, (_p, resume) => resume("handled"));
  assert.equal(Kyoot.runSync(k as never), "handled continued");
});

test("a throw inside onOp is a defect raised where the handler is installed", () => {
  const boom = new Error("boom");
  const events: string[] = [];
  const body = Kyoot.gen(function* () {
    try {
      yield* makeOp("myfx", undefined);
    } catch {
      events.push("the op's own catch");
    } finally {
      events.push("finally");
    }
  });
  const handled = makeHandler("myfx", body as never, () => {
    throw boom;
  });
  const k = handled.pipe(Kyoot.catchDefect((d) => (d === boom ? "caught" : "wrong")));
  assert.equal(Kyoot.runSync(k as never), "caught");
  assert.deepEqual(events, ["finally"]);
});

test("resume.with continues the program at the op, where its own handlers see it", () => {
  const Fetch = effect<string, string, { fail: Op<string, never> }>()("fetch");
  const program = Fetch("a").pipe(Fail.catchAll((e: string) => `caught ${e}`));
  const failing = Fetch.handle((url) => Fail.fail(`no ${url}`));
  assert.equal(Kyoot.runSync(program.pipe(failing)), "caught no a");
});

test("intercept answers some ops and performs the rest for the handler outside", () => {
  const Fetch = effect<string, string>()("fetch");
  const cache = Fetch.intercept((url, next) => (url === "hot" ? "cached" : next(url)));
  const live = Fetch.handle((url) => `fetched ${url}`);
  const program = Kyoot.gen(function* () {
    return [yield* Fetch("hot"), yield* Fetch("cold")];
  });
  assert.deepEqual(Kyoot.runSync(program.pipe(cache, live)), ["cached", "fetched cold"]);
});

test("stacked intercepts each see the op once, innermost first", () => {
  const Ask = effect<string, string>()("ask");
  const seen: string[] = [];
  const tag = (name: string) => Ask.intercept((q, next) => (seen.push(name), next(`${q}>${name}`)));
  const k = Ask("q").pipe(
    tag("inner"),
    tag("middle"),
    tag("outer"),
    Ask.handle((q) => q),
  );
  assert.equal(Kyoot.runSync(k), "q>inner>middle>outer");
  assert.deepEqual(seen, ["inner", "middle", "outer"]);
});

test("an intercept keeps its state in a closure made per run", () => {
  const Fetch = effect<string, string>()("fetch");
  const memo = <A, S extends Row & { fetch?: Op<string, string> }>(k: Kyoot<A, S>) =>
    Kyoot.gen(function* () {
      const cache = new Map<string, string>();
      return yield* k.pipe(
        Fetch.intercept((url, next) => {
          const hit = cache.get(url);
          return hit !== undefined ? hit : next(url).map((a) => (cache.set(url, a), a));
        }),
      );
    });
  let calls = 0;
  const live = Fetch.handle((url) => `${url}#${++calls}`);
  const program = Kyoot.gen(function* () {
    return [yield* Fetch("a"), yield* Fetch("a"), yield* Fetch("b")];
  });
  const piped = program.pipe(memo, live);
  assert.deepEqual(Kyoot.runSync(piped), ["a#1", "a#1", "b#2"]);
  assert.deepEqual(Kyoot.runSync(piped), ["a#3", "a#3", "b#4"]);
});

test("Clock, Log, and Random intercept: scale time, redact, fix the dice", () => {
  const fast = Clock.intercept({ sleep: (ms, next) => next(ms / 10) });
  const redact = Log.intercept((e, next) =>
    next({ ...e, message: e.message.replace(/\d{4}/g, "****") }),
  );
  const loaded = Random.intercept(() => 0.5);
  const program = Kyoot.gen(function* () {
    yield* Clock.sleep(1000);
    yield* Log.info("card 4242");
    return yield* Random.int(6);
  });
  const [[n, logs], elapsed] = program.pipe(
    fast,
    redact,
    loaded,
    Log.collect,
    Clock.virtual,
    Kyoot.runSync,
  );
  assert.equal(n, 3);
  assert.equal(logs[0]?.message, "card ****");
  assert.equal(elapsed, 100);
});

test("Clock.intercept caps real sleeps under runPromise", async () => {
  const capped = Clock.intercept({ sleep: (ms, next) => next(Math.min(ms, 1)) });
  const start = Date.now();
  await Async.runPromise(Clock.sleep(10_000).pipe(capped));
  assert.ok(Date.now() - start < 1000);
});

test("Emit intercept rewrites values", () => {
  const double = Emit.intercept((e: number, next) => next(e * 2));
  const program = Kyoot.gen(function* () {
    yield* Emit.value(1);
    yield* Emit.value(2);
    return yield* Kyoot.sync(() => 40);
  });
  const [v, emitted] = program.pipe(double, Emit.collect, Kyoot.runSync);
  assert.deepEqual([v, emitted], [40, [2, 4]]);
});

test("Fail.intercept sees a failure on its way out and passes it on", () => {
  const tap = Fail.intercept(function* (e: string, next) {
    yield* Log.error(e);
    return yield* next(`${e}!`);
  });
  const [r, logs] = Fail.fail("boom").pipe(tap, Fail.run, Log.collect, Kyoot.runSync);
  assert.equal(r.ok, false);
  if (!r.ok) assert.deepEqual(r.cause, { _tag: "Fail", error: "boom!" });
  assert.equal(logs[0]?.message, "boom");
});

test("Env intercept wraps the service the handler outside provides", () => {
  const Db = Env.tag<{ find(id: string): string }>()("db");
  const loud = Db.intercept((_, next) =>
    next().map((db) => ({ find: (id: string) => db.find(id).toUpperCase() })),
  );
  const program = Kyoot.gen(function* () {
    return (yield* Db).find("1");
  });
  assert.equal(program.pipe(loud, Db.provide({ find: () => "ada" }), Kyoot.runSync), "ADA");
});

test("Var intercept validates a set; the failure lands at the set", () => {
  const Balance = Var.tag<number>()("balance");
  class Negative {
    readonly _tag = "Negative";
  }
  const guard = Balance.intercept.set((value, next) =>
    value < 0 ? Fail.fail(new Negative()) : next(value),
  );
  const program = Kyoot.gen(function* () {
    yield* Balance.set(5);
    const refused = yield* Balance.set(-1).pipe(Fail.catchTag("Negative", () => "refused"));
    return [yield* Balance.get, refused];
  });
  const [[v, refused], final] = program.pipe(guard, Balance.run(0), Fail.orThrow, Kyoot.runSync);
  assert.deepEqual([v, refused, final], [5, "refused", 5]);
});

test("Resource intercept sees each acquisition and can wrap its open", () => {
  const events: string[] = [];
  const audit = Resource.intercept((res, next) => {
    events.push("acquire");
    return next({
      ...res,
      open: res.open.map((r) => (events.push(`opened ${String(r)}`), r)),
    });
  });
  const program = Kyoot.gen(function* () {
    yield* Resource.acquire(Kyoot.succeed("a"), () => events.push("close a"));
    yield* Resource.acquire(Kyoot.succeed("b"), () => events.push("close b"));
  });
  program.pipe(audit, Resource.run, Kyoot.runSync);
  assert.deepEqual(events, ["acquire", "opened a", "acquire", "opened b", "close b", "close a"]);
});

test("Async intercept sees promise ops; fork and join are effects of their own", async () => {
  let ops = 0;
  const count = Async.intercept((op, next) => (ops++, next(op)));
  const program = Kyoot.gen(function* () {
    const fiber = yield* Fiber.fork(Kyoot.succeed(1));
    return (yield* Fiber.join(fiber)) + (yield* Async.fromPromise(() => Promise.resolve(1)));
  });
  assert.equal(await Async.runPromise(program.pipe(count)), 2);
  assert.equal(ops, 1);
});

test("resume.with computes the answer at the op, so a throw lands where the op was performed", () => {
  const Parse = effect<string, number>()("parse");
  const events: string[] = [];
  const program = Kyoot.gen(function* () {
    try {
      return yield* Parse("not a number");
    } catch (e) {
      events.push((e as Error).message);
      return -1;
    }
  });
  const parse = Parse.control((s, resume) =>
    resume.with(
      Kyoot.succeed(s).map((s) => {
        const n = Number(s);
        if (Number.isNaN(n)) throw new Error(`bad number: ${s}`);
        return n;
      }),
    ),
  );
  assert.equal(Kyoot.runSync(program.pipe(parse)), -1);
  assert.deepEqual(events, ["bad number: not a number"]);
  assert.equal(Kyoot.runSync(Parse("42").pipe(parse)), 42);
});

test("service handles a group of effects over shared state", () => {
  const Store = service("store", {
    get: effect<void, number>(),
    put: effect<number, void>(),
  });
  let total = 0;
  const program = Kyoot.gen(function* () {
    yield* Store.put(2);
    yield* Store.put(3);
    return yield* Store.get();
  });
  assert.equal(
    Kyoot.runSync(
      program.pipe(
        Store.handle({
          get: () => total,
          put: (n) => void (total += n),
        }),
      ),
    ),
    5,
  );
});

test("generator callbacks work uniformly in handle, intercept, control, catchAll, and acquire", () => {
  const Fetch = effect<string, string>()("fetch");
  const program = Kyoot.gen(function* () {
    const conn = yield* Resource.acquire(Kyoot.succeed("db"), function* (c) {
      yield* Log.info(`close:${c}`);
    });
    const value = yield* Fetch(conn);
    if (value === "bad") yield* Fail.fail("boom");
    return value;
  });

  const [value, logs] = Kyoot.runSync(
    program.pipe(
      Fetch.intercept(function* (url, next) {
        yield* Log.info(`before:${url}`);
        const res = yield* next(`${url}!`);
        yield* Log.info(`after:${res}`);
        return res;
      }),
      Fetch.handle(function* (url) {
        yield* Log.info(`handle:${url}`);
        return "bad";
      }),
      Fail.catchAll(function* (e: string) {
        yield* Log.warn(`caught:${e}`);
        return "recovered";
      }),
      Resource.run,
      Log.collect,
    ),
  );

  assert.equal(value, "recovered");
  assert.deepEqual(
    logs.map((l) => l.message),
    ["before:db", "handle:db!", "after:bad", "caught:boom", "close:db"],
  );
});

test("Kyoot.perRun and Kyoot.defer isolate state per run across handle and intercept", () => {
  const Ping = effect<void, number>()("ping");
  const counter = Kyoot.perRun(() => {
    let n = 0;
    return Ping.handle(() => ++n);
  });
  const prog = Kyoot.gen(function* () {
    return [yield* Ping(), yield* Ping()];
  }).pipe(counter);
  assert.deepEqual(Kyoot.runSync(prog), [1, 2]);
  assert.deepEqual(Kyoot.runSync(prog), [1, 2]);

  const deferred = Kyoot.defer(() => {
    let n = 0;
    return Ping().pipe(Ping.handle(() => ++n));
  });
  assert.equal(Kyoot.runSync(deferred), 1);
  assert.equal(Kyoot.runSync(deferred), 1);
});

test("void-answering effects provide collect and discard directly", () => {
  const Audit = effect<string, void>()("audit");
  const prog = Kyoot.gen(function* () {
    yield* Audit("a");
    yield* Audit("b");
    return 42;
  });
  assert.deepEqual(Kyoot.runSync(prog.pipe(Audit.collect)), [42, ["a", "b"]]);
  assert.equal(Kyoot.runSync(prog.pipe(Audit.discard)), 42);
});
