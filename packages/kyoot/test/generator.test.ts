import assert from "node:assert/strict";
import { test } from "node:test";
import { Clock, effect, Fail, Fiber, Kyoot } from "../src/index.ts";
import * as Sim from "../src/sim/index.ts";

const StopId = Symbol("stop");
const Stop = effect<string, never>()(StopId, "stop");
const HoldId = Symbol("hold");
const Hold = effect<undefined, undefined>()(HoldId, "hold");
const MissingId = Symbol("missing");
const Missing = effect<undefined, never>()(MissingId, "missing");
const CleanupId = Symbol("cleanup");
const Cleanup = effect<undefined, undefined>()(CleanupId, "cleanup");

// Local stand-in for the deleted Resource module, built on effect() + ensuring.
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

test("generator: finally runs when Fail.run drops the continuation", () => {
  const events: string[] = [];
  const prog = Kyoot.gen(function* () {
    try {
      yield* Fail.fail("stop");
    } finally {
      events.push("finally");
    }
  }).pipe(Fail.run);
  assert.deepEqual(Kyoot.runSync(prog), { ok: false, cause: { _tag: "Fail", error: "stop" } });
  assert.deepEqual(events, ["finally"]);
});

test("generator: catchAll recovers, then the dropped frame closes", () => {
  const events: string[] = [];
  const prog = Kyoot.gen(function* () {
    try {
      yield* Fail.fail("stop");
    } finally {
      events.push("finally");
    }
  }).pipe(
    Fail.catchAll(() =>
      Kyoot.sync(() => {
        events.push("recover");
        return "recovered";
      }),
    ),
  );
  assert.equal(Kyoot.runSync(prog), "recovered");
  assert.deepEqual(events, ["recover", "finally"]);
});

test("generator: finally runs when Fail.orThrow drops the continuation", () => {
  const events: string[] = [];
  const prog = Kyoot.gen(function* () {
    try {
      yield* Fail.fail("stop");
    } finally {
      events.push("finally");
    }
  }).pipe(Fail.orThrow);
  assert.throws(
    () => Kyoot.runSync(prog),
    (e: unknown) => e === "stop",
  );
  assert.deepEqual(events, ["finally"]);
});

test("generator: finally runs when a custom handler answers without resuming", () => {
  const events: string[] = [];
  const prog = Kyoot.gen(function* () {
    try {
      yield* Stop("now");
    } finally {
      events.push("finally");
    }
    return "unreachable";
  }).pipe(Stop.control((reason) => Kyoot.succeed(`stopped: ${reason}`)));
  assert.equal(Kyoot.runSync(prog), "stopped: now");
  assert.deepEqual(events, ["finally"]);
});

test("generator: nested generators close innermost first", () => {
  const events: string[] = [];
  const prog = Kyoot.gen(function* () {
    try {
      yield* Kyoot.gen(function* () {
        try {
          yield* Fail.fail("stop");
        } finally {
          events.push("inner");
        }
      });
    } finally {
      events.push("outer");
    }
  }).pipe(Fail.run);
  assert.equal(Kyoot.runSync(prog).ok, false);
  assert.deepEqual(events, ["inner", "outer"]);
});

test("generator: a defect closes the frames it unwinds past", () => {
  const events: string[] = [];
  const boom = new Error("boom");
  const prog = Kyoot.gen(function* () {
    try {
      yield* Kyoot.gen(function* () {
        try {
          yield* Kyoot.sync(() => {
            throw boom;
          });
        } finally {
          events.push("inner");
        }
      });
    } finally {
      events.push("outer");
    }
  }).pipe(Fail.run);
  const r = Kyoot.runSync(prog);
  assert.equal(!r.ok && r.cause._tag === "Defect" && r.cause.defect, boom);
  assert.deepEqual(events, ["inner", "outer"]);
});

test("generator: finally still runs on normal completion and on a thrown error", () => {
  const events: string[] = [];
  assert.equal(
    Kyoot.runSync(
      Kyoot.gen(function* () {
        try {
          return yield* Kyoot.succeed("done");
        } finally {
          events.push("returned");
        }
      }),
    ),
    "done",
  );
  const boom = new Error("boom");
  assert.throws(
    () =>
      Kyoot.runSync(
        Kyoot.gen(function* () {
          try {
            yield* Kyoot.succeed(1);
            throw boom;
          } finally {
            events.push("threw");
          }
        }),
      ),
    (e: unknown) => e === boom,
  );
  assert.deepEqual(events, ["returned", "threw"]);
});

test("generator: finally runs before an outer Resource releases", () => {
  const events: string[] = [];
  const prog = Kyoot.gen(function* () {
    yield* Resource.acquire(Kyoot.succeed("conn"), () => Kyoot.sync(() => events.push("release")));
    try {
      yield* Fail.fail("stop");
    } finally {
      events.push("finally");
    }
  }).pipe(Resource.run, Fail.run);
  assert.equal(Kyoot.runSync(prog).ok, false);
  assert.deepEqual(events, ["finally", "release"]);
});

test("generator: a finally may perform effects while its frame is cancelled", () => {
  const events: string[] = [];
  const prog = Kyoot.gen(function* () {
    try {
      yield* Fail.fail("stop");
    } finally {
      yield* Cleanup(undefined);
      events.push("after the effect");
    }
  }).pipe(
    Cleanup.handle(() =>
      Kyoot.sync((): undefined => {
        events.push("cleanup handled");
        return undefined;
      }),
    ),
    Fail.run,
  );
  assert.deepEqual(Kyoot.runSync(prog), { ok: false, cause: { _tag: "Fail", error: "stop" } });
  assert.deepEqual(events, ["cleanup handled", "after the effect"]);
});

test("generator: a finally that throws is a defect, raised after the rest of the cleanup", () => {
  const events: string[] = [];
  const boom = new Error("from finally");
  const raise = () => {
    throw boom;
  };
  const prog = Kyoot.gen(function* () {
    yield* Resource.acquire(Kyoot.succeed("conn"), () => Kyoot.sync(() => events.push("release")));
    try {
      yield* Fail.fail("stop");
    } finally {
      raise();
    }
  }).pipe(Resource.run, Fail.run);
  assert.deepEqual(Kyoot.runSync(prog), { ok: false, cause: { _tag: "Defect", defect: boom } });
  assert.deepEqual(events, ["release"]);
});

test("generator: an unhandled effect at the edge closes the frame", () => {
  const events: string[] = [];
  const prog = Kyoot.gen(function* () {
    try {
      yield* Stop("now");
    } finally {
      events.push("finally");
    }
  });
  assert.throws(
    () => Kyoot.runSync(prog as never),
    (e: unknown) => e instanceof Error && e.message.includes("unhandled effect 'stop'"),
  );
  assert.deepEqual(events, ["finally"]);
});

test("generator: finally runs when a fiber is interrupted", () => {
  const events: string[] = [];
  const prog = Kyoot.gen(function* () {
    const fiber = yield* Fiber.fork(
      Kyoot.gen(function* () {
        try {
          yield* Clock.sleep(10_000);
        } finally {
          events.push("finally");
        }
      }),
    );
    yield* Fiber.interrupt(fiber);
    return yield* Fiber.wait(fiber);
  });
  const r = Sim.run(prog, { seed: 0 });
  assert.deepEqual(r.exit, { ok: true, value: { ok: false, cause: { _tag: "Interrupted" } } });
  assert.deepEqual(events, ["finally"]);
});

test("generator: a drop that ends in an unhandled effect still closes the frame", () => {
  const events: string[] = [];
  const prog = Kyoot.gen(function* () {
    try {
      yield* Stop("now");
    } finally {
      events.push("finally");
    }
  }).pipe(Stop.control(() => Missing(undefined)));
  assert.throws(
    () => Kyoot.runSync(prog as never),
    (e: unknown) => e instanceof Error && e.message.includes("unhandled effect 'missing'"),
  );
  assert.deepEqual(events, ["finally"]);
});

test("generator: a claimed continuation that never lands closes too", () => {
  const events: string[] = [];
  const prog = Kyoot.gen(function* () {
    try {
      yield* Hold(undefined);
    } finally {
      events.push("finally");
    }
  }).pipe(
    Hold.control((_payload, resume) => {
      const landing = resume(undefined);
      return Missing(undefined).flatMap(() => landing);
    }),
  );
  assert.throws(
    () => Kyoot.runSync(prog as never),
    (e: unknown) => e instanceof Error && e.message.includes("unhandled effect 'missing'"),
  );
  assert.deepEqual(events, ["finally"]);
});

test("generator: frames queued behind a cleanup program close when the machine stops", () => {
  const events: string[] = [];
  const inner = Kyoot.gen(function* () {
    try {
      yield* Resource.acquire(Kyoot.succeed(1), () => Missing(undefined));
      yield* Stop("now");
    } finally {
      events.push("inner");
    }
  }).pipe(Resource.run);
  const middle = Kyoot.gen(function* () {
    try {
      yield* inner;
    } finally {
      events.push("middle");
    }
  });
  const outer = Kyoot.gen(function* () {
    try {
      yield* middle;
    } finally {
      events.push("outer");
    }
  }).pipe(Stop.control(() => Kyoot.succeed("stopped")));
  assert.throws(
    () => Kyoot.runSync(outer as never),
    (e: unknown) => e instanceof Error && e.message.includes("unhandled effect 'missing'"),
  );
  assert.deepEqual(events, ["inner", "middle", "outer"]);
});

test("generator: an outer finally that throws replaces the inner one's error", () => {
  const events: string[] = [];
  const inner = new Error("inner");
  const outer = new Error("outer");
  const raise = (error: Error) => {
    throw error;
  };
  const prog = Kyoot.gen(function* () {
    try {
      yield* Kyoot.gen(function* () {
        try {
          yield* Fail.fail("stop");
        } finally {
          events.push("inner");
          raise(inner);
        }
      });
    } finally {
      events.push("outer");
      raise(outer);
    }
  }).pipe(Fail.run);
  assert.deepEqual(Kyoot.runSync(prog), { ok: false, cause: { _tag: "Defect", defect: outer } });
  assert.deepEqual(events, ["inner", "outer"]);
});

test("generator: the outer error also wins when the machine stops with a stack", () => {
  const events: string[] = [];
  const inner = new Error("inner");
  const outer = new Error("outer");
  const raise = (error: Error) => {
    throw error;
  };
  const prog = Kyoot.gen(function* () {
    try {
      yield* Kyoot.gen(function* () {
        try {
          yield* Missing(undefined);
        } finally {
          events.push("inner");
          raise(inner);
        }
      });
    } finally {
      events.push("outer");
      raise(outer);
    }
  });
  assert.throws(
    () => Kyoot.runSync(prog as never),
    (e: unknown) => e === outer,
  );
  assert.deepEqual(events, ["inner", "outer"]);
});

test("generator: a handler that discards the resume token still drops the continuation", () => {
  const events: string[] = [];
  const prog = Kyoot.gen(function* () {
    yield* Resource.acquire(Kyoot.succeed(1), () => Kyoot.sync(() => events.push("release")));
    try {
      yield* Hold(undefined);
    } finally {
      events.push("finally");
    }
    return "unreachable";
  }).pipe(
    Resource.run,
    Hold.control((_payload, resume) => {
      resume(undefined);
      return Kyoot.succeed("stopped");
    }),
  );
  assert.equal(Kyoot.runSync(prog), "stopped");
  assert.deepEqual(events, ["finally", "release"]);
});

test("generator: a token saved past a closed continuation cannot restore it", () => {
  const events: string[] = [];
  let token: unknown;
  const prog = Kyoot.gen(function* () {
    try {
      yield* Hold(undefined);
      events.push("resumed");
    } finally {
      events.push("finally");
    }
  }).pipe(
    Hold.control((_payload, resume) => {
      token = resume(undefined);
      return Missing(undefined);
    }),
  );
  assert.throws(
    () => Kyoot.runSync(prog as never),
    (e: unknown) => e instanceof Error && e.message.includes("unhandled effect 'missing'"),
  );
  assert.deepEqual(events, ["finally"]);
  assert.throws(
    () => Kyoot.runSync(token as never),
    /resume used outside the operation it answers/,
  );
  assert.deepEqual(events, ["finally"]);
});

test("generator: a dropped continuation releases its resources when the machine stops", () => {
  const events: string[] = [];
  const held = Kyoot.gen(function* () {
    try {
      yield* Kyoot.gen(function* () {
        yield* Resource.acquire(Kyoot.succeed(1), () => Kyoot.sync(() => events.push("release")));
        yield* Hold(undefined);
      }).pipe(Resource.run);
    } finally {
      events.push("outer");
    }
  });
  const answer = Kyoot.gen(function* () {
    yield* Resource.acquire(Kyoot.succeed(2), () => Missing(undefined));
    yield* Stop("now");
  }).pipe(Resource.run);
  const prog = held.pipe(
    Hold.control(() => answer),
    Stop.control(() => Kyoot.succeed(undefined)),
  );
  assert.throws(
    () => Kyoot.runSync(prog as never),
    (e: unknown) => e instanceof Error && e.message.includes("unhandled effect 'missing'"),
  );
  assert.deepEqual(events, ["release", "outer"]);
});

test("generator: an abort during cleanup replaces the error a finally raised", () => {
  const events: string[] = [];
  const boom = new Error("boom");
  const raise = () => {
    throw boom;
  };
  const prog = Kyoot.gen(function* () {
    yield* Resource.acquire(Kyoot.succeed("outer"), () => Cleanup(undefined));
    try {
      yield* Kyoot.gen(function* () {
        yield* Resource.acquire(Kyoot.succeed("inner"), () =>
          Kyoot.sync(() => events.push("inner release")),
        );
        yield* Stop("now");
      }).pipe(Resource.run);
    } finally {
      events.push("finally");
      raise();
    }
  }).pipe(
    Resource.run,
    Stop.control(() => Kyoot.succeed(undefined)),
    Cleanup.control(() => Kyoot.succeed("cleanup aborted")),
  );
  assert.equal(Kyoot.runSync(prog), "cleanup aborted");
  assert.deepEqual(events, ["inner release", "finally"]);
});
