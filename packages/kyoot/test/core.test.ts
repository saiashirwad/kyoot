import assert from "node:assert/strict";
import { test } from "node:test";
import { makeHandler, makeOp, op, succeed } from "../src/core.ts";
import { Clock, effect, Fail, Fiber, Kyoot, Random } from "../src/index.ts";
import { FORK_ID } from "../src/kernel.ts";
import { RANDOM_ID } from "../src/random.ts";
import type { Fiber as FiberHandle, ForkRequest, Row } from "../src/index.ts";
import * as Sim from "../src/sim/index.ts";

// Local stand-ins for the deleted effect modules, built on effect().

type LogEntry = { readonly level: "debug" | "info" | "warn" | "error"; readonly message: string };

const LogFxId = Symbol("log");
const LogFx = effect<LogEntry, void>()(LogFxId, "log");

const collectVoid =
  <P>(
    handle: (onOp: (payload: P) => Kyoot<void, never>) => (k: Kyoot<any, any>) => Kyoot<any, any>,
  ) =>
  (k: Kyoot<any, any>): Kyoot<any, never> =>
    Kyoot.gen(function* () {
      const seen: P[] = [];
      const a = yield* k.pipe(
        handle((p) =>
          Kyoot.sync(() => {
            seen.push(p);
          }),
        ),
      );
      return [a, seen] as const;
    }) as never;

const Log = {
  fx: LogFx,
  info: (message: string) => LogFx({ level: "info", message }),
  warn: (message: string) => LogFx({ level: "warn", message }),
  error: (message: string) => LogFx({ level: "error", message }),
  intercept: LogFx.intercept,
  handle: LogFx.handle,
  collect: collectVoid<LogEntry>(LogFx.handle),
};

// Shares Random's token, so intercepting it fixes Random.int/next.
const RandFx = effect<void, number>()(RANDOM_ID, "random");

const makeVar = <V, const Id extends string = string>(id: Id) => {
  const getId = Symbol(`var/${id}/get`);
  const getFx = effect<void, V>()(getId, `var/${id}/get`);
  const setId = Symbol(`var/${id}/set`);
  const setFx = effect<V, void>()(setId, `var/${id}/set`);
  const updateId = Symbol(`var/${id}/update`);
  const updateFx = effect<(value: V) => V, void>()(updateId, `var/${id}/update`);
  const run =
    (initial: V) =>
    <A, S extends Row>(
      k: Kyoot<A, S>,
    ): Kyoot<
      readonly [A, V],
      Exclude<
        S,
        | { readonly _id: { readonly _name: `var/${Id}/get` } }
        | { readonly _id: { readonly _name: `var/${Id}/set` } }
        | { readonly _id: { readonly _name: `var/${Id}/update` } }
      >
    > =>
      Kyoot.gen(function* () {
        let value = initial;
        let scoped: Kyoot<A, any> = k as Kyoot<A, any>;
        scoped = getFx.handle(() => Kyoot.succeed(value))(scoped) as Kyoot<A, any>;
        scoped = setFx.handle((v) =>
          Kyoot.sync(() => {
            value = v;
          }),
        )(scoped) as Kyoot<A, any>;
        scoped = updateFx.handle((f) =>
          Kyoot.sync(() => {
            value = f(value);
          }),
        )(scoped) as Kyoot<A, any>;
        const a = yield* scoped;
        return [a, value] as const;
      }) as never;
  return {
    get: getFx(),
    set: setFx,
    update: updateFx,
    intercept: { get: getFx.intercept, set: setFx.intercept, update: updateFx.intercept },
    run,
  };
};

const Count = makeVar<number>("count");

const EmitFxId = Symbol("emit");
const EmitFx = effect<number, void>()(EmitFxId, "emit");

type ResourceOp = {
  readonly open: Kyoot<unknown, any>;
  readonly close: (r: any) => Kyoot<unknown, any>;
};

const ResFxId = Symbol("resource");
const ResFx = effect<ResourceOp, unknown>()(ResFxId, "resource");

const acquireRes = <R>(open: Kyoot<R, any>, close: (r: R) => Kyoot<unknown, any>): Kyoot<R, any> =>
  ResFx({ open: open as never, close: close as never }) as never;

const runRes = (k: Kyoot<any, any>): Kyoot<any, never> =>
  Kyoot.gen(function* () {
    const finalizers: Array<() => unknown> = [];
    const finalize = (): Kyoot<unknown, any> =>
      Kyoot.gen(function* () {
        let failed: { defect: unknown } | undefined;
        const record = (defect: unknown): Kyoot<void, never> => (
          (failed ??= { defect }),
          Kyoot.succeed(undefined)
        );
        for (let i = finalizers.length - 1; i >= 0; i--) {
          let r: unknown;
          try {
            r = finalizers[i]!();
          } catch (defect) {
            record(defect);
            continue;
          }
          if (Kyoot.isKyoot(r)) yield* r.pipe(Kyoot.catchDefect(record));
        }
        if (failed !== undefined) throw failed.defect;
      }) as never;
    const scope = k.pipe(
      ResFx.control((_res, resume) =>
        resume.with(
          _res.open.map((r) => {
            finalizers.push(() => _res.close(r));
            return r;
          }) as never,
        ),
      ),
    );
    return yield* scope.pipe(Kyoot.ensuring(finalize()));
  }) as never;

const Resource = { acquire: acquireRes, run: runRes, intercept: ResFx.intercept };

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

test("a callback that returns no program raises, instead of hanging or ending the run", () => {
  const events: string[] = [];
  for (const value of [undefined, null, 5, "text"]) {
    const k = Kyoot.succeed(1)
      .flatMap((() => value) as never)
      .pipe(Kyoot.ensuring(Kyoot.sync(() => events.push("cleanup"))));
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
  const k = makeOp("nope", undefined);
  assert.throws(
    () => Kyoot.runSync(k as never),
    (e: unknown) => e instanceof Error && e.message.includes("unhandled effect 'nope'"),
  );
});

test("a continuation dropped by its handler cannot be resumed later", () => {
  const AskId = Symbol("ask");
  const Ask = effect<string, number>()(AskId, "ask");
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
  const AskId = Symbol("ask");
  const Ask = effect<string, number>()(AskId, "ask");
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
  const AskId = Symbol("ask");
  const Ask = effect<string, number>()(AskId, "ask");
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
  const AskId = Symbol("ask");
  const Ask = effect<string, number>()(AskId, "ask");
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
  const AskId = Symbol("ask");
  const Ask = effect<string, number>()(AskId, "ask");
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
  const AskId = Symbol("ask");
  const Ask = effect<string, number>()(AskId, "ask");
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
  const AskId = Symbol("ask");
  const Ask = effect<string, number>()(AskId, "ask");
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
  const k = handled.pipe(Kyoot.catchDefect((d) => Kyoot.succeed(d === boom ? "caught" : "wrong")));
  assert.equal(Kyoot.runSync(k as never), "caught");
  assert.deepEqual(events, ["finally"]);
});

test("a throw inside a handle callback is a defect raised where the handler is installed", () => {
  const boom = new Error("boom");
  const events: string[] = [];
  const AskId = Symbol("ask/handle-throw");
  const Ask = effect<string, number>()(AskId, "ask/handle-throw");
  const body = Kyoot.gen(function* () {
    try {
      yield* Ask("n");
    } catch {
      events.push("the op's own catch");
    } finally {
      events.push("finally");
    }
  });
  const handled = body.pipe(
    Ask.handle((): Kyoot<never, never> => {
      throw boom;
    }),
  );
  const k = handled.pipe(Kyoot.catchDefect((d) => Kyoot.succeed(d === boom ? "caught" : "wrong")));
  assert.equal(Kyoot.runSync(k), "caught");
  assert.deepEqual(events, ["finally"]);
});

test("resume.with continues the program at the op, where its own handlers see it", () => {
  const FetchId = Symbol("fetch");
  const Fetch = effect<string, string, Fail.FailRow<string>>()(FetchId, "fetch");
  const program = Fetch("a").pipe(Fail.catchAll((e: string) => Kyoot.succeed(`caught ${e}`)));
  const failing = Fetch.handle((url) => Fail.fail(`no ${url}`));
  assert.equal(Kyoot.runSync(program.pipe(failing)), "caught no a");
});

test("intercept answers some ops and performs the rest for the handler outside", () => {
  const FetchId = Symbol("fetch");
  const Fetch = effect<string, string>()(FetchId, "fetch");
  const cache = Fetch.intercept((url, next) =>
    url === "hot" ? Kyoot.succeed("cached") : next(url),
  );
  const live = Fetch.handle((url) => Kyoot.succeed(`fetched ${url}`));
  const program = Kyoot.gen(function* () {
    return [yield* Fetch("hot"), yield* Fetch("cold")];
  });
  assert.deepEqual(Kyoot.runSync(program.pipe(cache, live)), ["cached", "fetched cold"]);
});

test("stacked intercepts each see the op once, innermost first", () => {
  const AskId = Symbol("ask");
  const Ask = effect<string, string>()(AskId, "ask");
  const seen: string[] = [];
  const tag = (name: string) => Ask.intercept((q, next) => (seen.push(name), next(`${q}>${name}`)));
  const k = Ask("q").pipe(
    tag("inner"),
    tag("middle"),
    tag("outer"),
    Ask.handle((q) => Kyoot.succeed(q)),
  );
  assert.equal(Kyoot.runSync(k), "q>inner>middle>outer");
  assert.deepEqual(seen, ["inner", "middle", "outer"]);
});

test("an intercept keeps its state in a closure made per run", () => {
  const FetchId = Symbol("fetch");
  const Fetch = effect<string, string>()(FetchId, "fetch");
  const memo = <A, S extends Row>(k: Kyoot<A, S>) =>
    Kyoot.gen(function* () {
      const cache = new Map<string, string>();
      return yield* k.pipe(
        Fetch.intercept((url, next) => {
          const hit = cache.get(url);
          return hit !== undefined
            ? Kyoot.succeed(hit)
            : next(url).map((a) => (cache.set(url, a), a));
        }),
      );
    });
  let calls = 0;
  const live = Fetch.handle((url) => Kyoot.succeed(`${url}#${++calls}`));
  const program = Kyoot.gen(function* () {
    return [yield* Fetch("a"), yield* Fetch("a"), yield* Fetch("b")];
  });
  const piped = program.pipe(memo, live);
  assert.deepEqual(Kyoot.runSync(piped), ["a#1", "a#1", "b#2"]);
  assert.deepEqual(Kyoot.runSync(piped), ["a#3", "a#3", "b#4"]);
});

const virtualClock = (k: Kyoot<any, any>): Kyoot<any, never> =>
  Kyoot.gen(function* () {
    let elapsed = 0;
    const a = yield* k.pipe(
      Clock.sleep.handle((ms) =>
        Kyoot.sync(() => {
          elapsed += ms;
        }),
      ),
    );
    return [a, elapsed] as const;
  }) as never;

test("Clock, Log, and Random intercept: scale time, redact, fix the dice", () => {
  const fast = Clock.sleep.intercept((ms, next) => next(ms / 10));
  const redact = Log.intercept((e, next) =>
    next({ ...e, message: e.message.replace(/\d{4}/g, "****") }),
  );
  const loaded = RandFx.intercept(() => Kyoot.succeed(0.5));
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
    virtualClock,
    Kyoot.runSync,
  );
  assert.equal(n, 3);
  assert.equal(logs[0]?.message, "card ****");
  assert.equal(elapsed, 100);
});

test("Clock.sleep.intercept caps sleeps under Sim", () => {
  const capped = Clock.sleep.intercept((ms, next) => next(Math.min(ms, 1)));
  const r = Sim.run(Clock.sleep(10_000).pipe(capped), { seed: 0 });
  assert.deepEqual(r.exit, { ok: true, value: undefined });
  assert.equal(r.now, 1);
});

test("Emit intercept rewrites values", () => {
  const double = EmitFx.intercept((e: number, next) => next(e * 2));
  const program = Kyoot.gen(function* () {
    yield* EmitFx(1);
    yield* EmitFx(2);
    return yield* Kyoot.sync(() => 40);
  });
  const [v, emitted] = program.pipe(double, collectVoid<number>(EmitFx.handle), Kyoot.runSync);
  assert.deepEqual([v, emitted], [40, [2, 4]]);
});

test("Fail.intercept sees a failure on its way out and passes it on", () => {
  const tap = Fail.intercept((e: string, next) =>
    Kyoot.gen(function* () {
      yield* Log.error(e);
      return yield* next(`${e}!`);
    }),
  );
  const [r, logs] = Fail.fail("boom").pipe(tap, Fail.run, Log.collect, Kyoot.runSync);
  assert.equal(r.ok, false);
  if (!r.ok) assert.deepEqual(r.cause, { _tag: "Fail", error: "boom!" });
  assert.equal(logs[0]?.message, "boom");
});

test("a local env intercept wraps the handler the outside provides", () => {
  const DbFxId = Symbol("env/db");
  const DbFx = effect<void, { find(id: string): string }>()(DbFxId, "env/db");
  const loud = DbFx.intercept((_, next) =>
    next(undefined).map((db) => ({ find: (id: string) => db.find(id).toUpperCase() })),
  );
  const program = Kyoot.gen(function* () {
    return (yield* DbFx()).find("1");
  });
  assert.equal(
    program.pipe(
      loud,
      DbFx.handle(() => Kyoot.succeed({ find: () => "ada" })),
      Kyoot.runSync,
    ),
    "ADA",
  );
});

test("Var intercept validates a set; the failure lands at the set", () => {
  const Balance = makeVar<number>("balance");
  class Negative {
    readonly _tag = "Negative";
  }
  const guard = Balance.intercept.set((value, next) =>
    value < 0 ? Fail.fail(new Negative()) : next(value),
  );
  const program = Kyoot.gen(function* () {
    yield* Balance.set(5);
    const refused = yield* Balance.set(-1).pipe(
      Fail.catchTag("Negative", () => Kyoot.succeed("refused")),
    );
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
    yield* Resource.acquire(Kyoot.succeed("a"), () => Kyoot.sync(() => events.push("close a")));
    yield* Resource.acquire(Kyoot.succeed("b"), () => Kyoot.sync(() => events.push("close b")));
  });
  program.pipe(audit, Resource.run, Kyoot.runSync);
  assert.deepEqual(events, ["acquire", "opened a", "acquire", "opened b", "close b", "close a"]);
});

test("a fork is an effect of its own: intercepting it counts forks, not joins", () => {
  let ops = 0;
  // Shares the kernel fork token, so intercepting it sees Fiber.fork ops.
  const ForkFx = effect<ForkRequest, FiberHandle<unknown, unknown>>()(FORK_ID, "fiber/fork");
  const count = ForkFx.intercept((_payload, next) => (ops++, next(_payload)));
  const program = Kyoot.gen(function* () {
    const fiber = yield* Fiber.fork(Kyoot.succeed(1));
    return (yield* Fiber.join(fiber)) + 1;
  });
  const r = Sim.run(program.pipe(count), { seed: 0 });
  assert.deepEqual(r.exit, { ok: true, value: 2 });
  assert.equal(ops, 1);
});

test("resume.with computes the answer at the op, so a throw lands where the op was performed", () => {
  const ParseId = Symbol("parse");
  const Parse = effect<string, number>()(ParseId, "parse");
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

test("two effects over shared state handle independently", () => {
  const GetId = Symbol("store/get");
  const Get = effect<void, number>()(GetId, "store/get");
  const PutId = Symbol("store/put");
  const Put = effect<number, void>()(PutId, "store/put");
  const store = new Map<string, number>();
  const program = Kyoot.gen(function* () {
    yield* Put(2);
    yield* Put(3);
    return yield* Get();
  });
  assert.equal(
    Kyoot.runSync(
      program.pipe(
        Get.handle(() => Kyoot.succeed(store.get("total") ?? 0)),
        Put.handle((n) =>
          Kyoot.sync(() => {
            store.set("total", (store.get("total") ?? 0) + n);
          }),
        ),
      ),
    ),
    5,
  );
});

test("generator callbacks work uniformly in handle, intercept, control, catchAll, and acquire", () => {
  const FetchId = Symbol("fetch");
  const Fetch = effect<string, string>()(FetchId, "fetch");
  const program = Kyoot.gen(function* () {
    const conn = yield* Resource.acquire(Kyoot.succeed("db"), (c) =>
      Kyoot.gen(function* () {
        yield* Log.info(`close:${c}`);
      }),
    );
    const value = yield* Fetch(conn);
    if (value === "bad") yield* Fail.fail("boom");
    return value;
  });

  const [value, logs] = Kyoot.runSync(
    program.pipe(
      Fetch.intercept((url, next) =>
        Kyoot.gen(function* () {
          yield* Log.info(`before:${url}`);
          const res = yield* next(`${url}!`);
          yield* Log.info(`after:${res}`);
          return res;
        }),
      ),
      Fetch.handle((url) =>
        Kyoot.gen(function* () {
          yield* Log.info(`handle:${url}`);
          return "bad";
        }),
      ),
      Fail.catchAll((e: string) =>
        Kyoot.gen(function* () {
          yield* Log.warn(`caught:${e}`);
          return "recovered";
        }),
      ),
      Resource.run,
      Log.collect,
    ),
  );

  assert.equal(value, "recovered");
  assert.deepEqual(
    logs.map((l: LogEntry) => l.message),
    ["before:db", "handle:db!", "after:bad", "caught:boom", "close:db"],
  );
});

test("Kyoot.defer isolates state per run across handle", () => {
  const PingId = Symbol("ping");
  const Ping = effect<void, number>()(PingId, "ping");
  const counter = <A, S extends Row>(k: Kyoot<A, S>) =>
    Kyoot.defer(() => {
      let n = 0;
      return Ping.handle(() => Kyoot.succeed(++n))(k);
    });
  const prog = Kyoot.gen(function* () {
    return [yield* Ping(), yield* Ping()];
  }).pipe(counter);
  assert.deepEqual(Kyoot.runSync(prog), [1, 2]);
  assert.deepEqual(Kyoot.runSync(prog), [1, 2]);

  const deferred = Kyoot.defer(() => {
    let n = 0;
    return Ping().pipe(Ping.handle(() => Kyoot.succeed(++n)));
  });
  assert.equal(Kyoot.runSync(deferred), 1);
  assert.equal(Kyoot.runSync(deferred), 1);
});

test("void effects can be collected and discarded with local helpers", () => {
  const AuditId = Symbol("audit");
  const Audit = effect<string, void>()(AuditId, "audit");
  const prog = Kyoot.gen(function* () {
    yield* Audit("a");
    yield* Audit("b");
    return 42;
  });
  assert.deepEqual(Kyoot.runSync(prog.pipe(collectVoid<string>(Audit.handle))), [42, ["a", "b"]]);
  assert.equal(Kyoot.runSync(prog.pipe(Audit.handle(() => Kyoot.succeed(undefined)))), 42);
});
