import assert from "node:assert/strict";
import { test } from "node:test";
import { Clock, effect, Fail, Fiber, Kyoot, op, type Row } from "../src/index.ts";
import * as Sim from "../src/sim/index.ts";
import { pending, Resource } from "./support.ts";

const Ask = effect("ask", {
  stop: op<string, never>(),
  hold: op(),
  tidy: op<void, string>(),
  missing: op<void, never>(),
});

const boom = new Error("boom");
const die = (error: Error = boom) =>
  Kyoot.defer((): never => {
    throw error;
  });

/** Runs `k` in a `try`, and `cleanup` in its `finally`. */
const closing = <A, S extends Row, S2 extends Row = never>(
  k: Kyoot<A, S>,
  cleanup: () => Kyoot<unknown, S2> | void,
) =>
  Kyoot.gen(function* () {
    try {
      return yield* k;
    } finally {
      const more = cleanup();
      if (more) yield* more;
    }
  });

test("a finally and an ensuring run however the program ends, innermost first", () => {
  type Any = Kyoot<any, any>;
  const runSync = (k: Any) => Kyoot.runSync(k as Kyoot<unknown>);
  const throws = (k: Any) => assert.throws(() => runSync(k));
  const stopped = Ask.stop("now");
  const ways: Record<string, readonly [body: Any, run: (k: Any) => unknown]> = {
    "with a value": [Kyoot.succeed("done"), runSync],
    "with a failure": [Fail.fail("no"), (k) => runSync(Fail.run(k))],
    "with a failure that is thrown": [Fail.fail(boom), (k) => throws(Fail.orThrow(k))],
    "with a defect": [die(), throws],
    "at an effect without a handler": [Ask.missing(), throws],
    "by control": [stopped, (k) => runSync(k.pipe(Ask.stop.control(() => "stopped")))],
    "by control that needs a handler": [
      stopped,
      (k) => throws(k.pipe(Ask.stop.control(() => Ask.missing()))),
    ],
    "by control that prepares to resume": [
      Ask.hold(),
      (k) =>
        runSync(
          k.pipe(
            Ask.hold.control((_, resume) => {
              resume();
              return "stopped";
            }),
          ),
        ),
    ],
    "by control that never gets to resume": [
      Ask.hold(),
      (k) => throws(k.pipe(Ask.hold.control((_, resume) => Ask.missing().flatMap(() => resume())))),
    ],
    "by cancel": [Ask.hold(), (k) => pending(Kyoot.step(k)).cancel()],
    "by dispose": [Ask.hold(), (k) => pending(Kyoot.step(k))[Symbol.dispose]()],
    "by an interrupt": [
      Clock.sleep(10),
      (k) => {
        const forked = Fiber.fork(k as Kyoot<unknown>);
        const program = forked.flatMap((f) => Clock.sleep(1).flatMap(() => Fiber.interrupt(f)));
        Sim.run(program, { seed: 0 });
      },
    ],
  };
  for (const [way, [body, run]] of Object.entries(ways)) {
    const log: string[] = [];
    const inner = closing(body, () => void log.push("inner"));
    const middle = inner.pipe(Kyoot.ensuring(() => log.push("middle")));
    run(closing(middle, () => void log.push("outer")));
    assert.deepEqual(log, ["inner", "middle", "outer"], way);
  }
});

test("a program cleans up before anyone recovers from its failure", () => {
  const log: string[] = [];
  const program = closing(Fail.fail("no"), () => void log.push("cleaned up")).pipe(
    Fail.catchAll(() => {
      log.push("recovered");
    }),
  );
  Kyoot.runSync(program);
  assert.deepEqual(log, ["cleaned up", "recovered"]);
});

test("cleanup may perform effects, and the handlers around it answer them", () => {
  const log: string[] = [];
  const tidy = () => Ask.tidy().map((by) => log.push(by));
  const by = (name: string) => Ask.tidy.handle(() => name);
  const inner = closing(Ask.stop("now"), tidy).pipe(by("inner"));
  const program = closing(inner, tidy).pipe(by("outer"));
  assert.equal(Kyoot.runSync(program.pipe(Ask.stop.control((reason) => reason))), "now");
  assert.deepEqual(log, ["inner", "outer"]);
  pending(Kyoot.step(program)).cancel();
  assert.deepEqual(log, ["inner", "outer", "inner", "outer"]);
});

test("an error in cleanup comes after the rest of it, and the last one is what is thrown", () => {
  const log: string[] = [];
  const inner = closing(Fail.fail("no"), () => {
    log.push("inner");
    throw new Error("inner");
  });
  const outer = closing(inner, () => {
    log.push("outer");
    throw boom;
  });
  assert.deepEqual(Kyoot.runSync(Fail.run(outer)), {
    ok: false,
    cause: { _tag: "Defect", defect: boom },
  });
  assert.deepEqual(log, ["inner", "outer"]);
});

test("whatever a program was doing, what its cleanup does comes in the place of that", () => {
  const bodies = {
    "a value": Kyoot.succeed("done"),
    "an error": die(new Error("first")),
    "a failure": Fail.fail("no"),
    "the end of the program": Ask.stop("stopped"),
  };
  type Body = Kyoot<string, any>;
  const throws = () => {
    throw boom;
  };
  const cleanups: Record<string, (body: Body) => Body> = {
    "an error that is caught further out": (body) =>
      closing(body, throws).pipe(Kyoot.catchDefect((error) => (error as Error).message)),
    "an error that is caught in the same generator": (body) =>
      Kyoot.gen(function* () {
        try {
          try {
            return yield* body;
          } finally {
            throws();
          }
        } catch (error) {
          return (error as Error).message;
        }
      }),
    "a failure": (body) =>
      closing(body, () => Fail.fail("boom")).pipe(Fail.catchAll((error) => `${error}`)),
    "a return": (body) =>
      Kyoot.gen(function* () {
        try {
          yield* body;
        } finally {
          // oxlint-disable-next-line no-unsafe-finally -- That this works is the point.
          return "boom";
        }
      }),
  };
  for (const [did, body] of Object.entries<Body>(bodies)) {
    for (const [does, clean] of Object.entries(cleanups)) {
      const program = clean(body)
        .map((value) => `${value}, and went on`)
        .pipe(
          Ask.stop.control((reason) => reason),
          Fail.orThrow,
        );
      assert.equal(Kyoot.runSync(program as Kyoot<string>), "boom, and went on", `${did}, ${does}`);
    }
  }
});

test("a cancelled program is over, so it can't catch what its cleanup throws", () => {
  const log: string[] = [];
  const program = closing(Ask.hold(), () => {
    throw boom;
  }).pipe(Kyoot.catchDefect(() => log.push("caught")));
  assert.throws(
    () => pending(Kyoot.step(program)).cancel(),
    (e) => e === boom,
  );
  assert.deepEqual(log, []);
});

test("a missing handler is what gets reported, with what the cleanup threw as its cause", () => {
  const program: Kyoot<unknown, any> = closing(Ask.missing(), () => {
    throw boom;
  });
  assert.throws(
    () => Kyoot.runSync(program as Kyoot<unknown>),
    (e) =>
      e instanceof Error && /unhandled effect 'ask\/missing'/.test(e.message) && e.cause === boom,
  );
});

test("cleanup that stops at a missing handler doesn't keep the rest from running", () => {
  const log: string[] = [];
  const inner = closing(Ask.stop("now"), () => Ask.missing());
  const program = closing(
    closing(inner, () => void log.push("middle")),
    () => void log.push("outer"),
  ).pipe(Ask.stop.control(() => "stopped"));
  assert.throws(() => Kyoot.runSync(program as Kyoot<unknown>), /unhandled effect 'ask\/missing'/);
  assert.deepEqual(log, ["middle", "outer"]);
});

test("control that stops the program from its cleanup decides how it ends", () => {
  const program = closing(
    closing(Ask.stop("first"), () => die()),
    () => Ask.stop("second"),
  ).pipe(Ask.stop.control((reason) => reason));
  assert.equal(Kyoot.runSync(program), "second");
});

test("a program that has been closed can't be resumed", () => {
  let token: Kyoot<never> | undefined;
  const log: string[] = [];
  const program = closing(Ask.hold(), () => void log.push("closed")).pipe(
    Ask.hold.control((_, resume) => {
      token = resume();
      return "stopped";
    }),
  );
  Kyoot.runSync(program);
  assert.throws(() => Kyoot.runSync(token!), /resume used outside the operation it answers/);
  assert.deepEqual(log, ["closed"]);
});

test("resources are closed newest first, all of them, after what uses them", () => {
  const log: string[] = [];
  const file = (name: string) =>
    Resource.acquire(Kyoot.succeed(name), () => {
      log.push(name);
      if (name === "b") throw boom;
    });
  const program = Kyoot.gen(function* () {
    for (const name of ["a", "b", "c"]) yield* file(name);
    yield* closing(Fail.fail("no"), () => void log.push("used"));
  }).pipe(Resource.run, Fail.run);
  assert.deepEqual(Kyoot.runSync(program), {
    ok: false,
    cause: { _tag: "Defect", defect: boom },
  });
  assert.deepEqual(log, ["used", "c", "b", "a"]);
});
