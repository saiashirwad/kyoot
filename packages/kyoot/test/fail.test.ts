import assert from "node:assert/strict";
import { test } from "node:test";
import { Clock, effect, Fail, Kyoot } from "../src/index.ts";
import type { Row } from "../src/index.ts";

// Local stand-in for the deleted Var module, built on effect().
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
  return { get: getFx(), set: setFx, update: updateFx, run };
};

const Total = makeVar<number>("Total");

test("Fail.run: success becomes Result.ok", () => {
  const flag = false as boolean;
  const prog = Kyoot.gen(function* () {
    if (flag) yield* Fail.fail("never");
    return 42;
  });
  const r = Kyoot.runSync(prog.pipe(Fail.run));
  assert.deepEqual(r, { ok: true, value: 42 });
});

test("Fail.run: typed failure becomes Result with a Fail cause", () => {
  const r = Kyoot.runSync(Fail.fail("nope").pipe(Fail.run));
  assert.deepEqual(r, { ok: false, cause: { _tag: "Fail", error: "nope" } });
});

test("Fail.run: a defect lands in the defect channel, not the error channel", () => {
  const boom = new Error("boom");
  const k = Kyoot.gen(function* () {
    yield* Kyoot.succeed(1);
    throw boom;
  }).pipe(Fail.run);
  const r = Kyoot.runSync(k);
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.cause._tag, "Defect");
  assert.equal(!r.ok && r.cause._tag === "Defect" && r.cause.defect, boom);
});

test("defects bypass Fail.catchAll", () => {
  const boom = new Error("boom");
  const k = Kyoot.succeed(1)
    .map(() => {
      throw boom;
    })
    .pipe(Fail.catchAll(() => Kyoot.succeed("recovered")));
  assert.throws(
    () => Kyoot.runSync(k),
    (e) => e === boom,
  );
});

test("Fail.catchAll replaces a typed failure with a new computation", () => {
  const k = Kyoot.gen(function* () {
    yield* Fail.fail("bad");
    return "unreachable";
  }).pipe(Fail.catchAll((e: string) => Kyoot.succeed(`caught ${e}`)));
  assert.equal(Kyoot.runSync(k), "caught bad");
});

test("Fail.orThrow throws the error value at the edge", () => {
  const err = new RangeError("too big");
  assert.throws(
    () => Kyoot.runSync(Fail.fail(err).pipe(Fail.orThrow)),
    (e) => e === err,
  );
});

test("handler order: Var before Fail is transactional — failure carries no state", () => {
  const prog = Kyoot.gen(function* () {
    yield* Total.update((t) => t + 10);
    yield* Fail.fail("out of stock");
    return "unreachable";
  });
  const r = Kyoot.runSync(prog.pipe(Total.run(0), Fail.run));
  assert.equal(r.ok, false);
});

test("handler order: Fail before Var — state survives failure", () => {
  const prog = Kyoot.gen(function* () {
    yield* Total.update((t) => t + 10);
    yield* Fail.fail("out of stock");
    return "unreachable";
  });
  const [r, state] = Kyoot.runSync(prog.pipe(Fail.run, Total.run(0)));
  assert.equal(r.ok, false);
  assert.equal(state, 10);
});

class NotFound {
  readonly _tag = "NotFound";
}
class Timeout {
  readonly _tag = "Timeout";
}

test("Fail.catchTag: handles one tag and re-fails the rest", () => {
  const prog = (e: NotFound | Timeout) =>
    Fail.fail(e).pipe(
      Fail.catchTag("NotFound", () => Kyoot.succeed("recovered")),
      Fail.run,
    );
  assert.deepEqual(Kyoot.runSync(prog(new NotFound())), { ok: true, value: "recovered" });
  const r = Kyoot.runSync(prog(new Timeout()));
  assert.ok(!r.ok && r.cause._tag === "Fail" && r.cause.error instanceof Timeout);
});

test("Fail.catchTag: passes on a failure that has no tag to read", () => {
  for (const error of [null, undefined, "text"]) {
    const k = Fail.fail(error).pipe(
      Fail.catchTag("NotFound", () => Kyoot.succeed("recovered")),
      Fail.run,
    );
    assert.deepEqual(Kyoot.runSync(k), { ok: false, cause: { _tag: "Fail", error } });
  }
});

const withSleeps = <A, S extends Row>(k: Kyoot<A, S>) =>
  Kyoot.defer(() => {
    const slept: number[] = [];
    return k
      .pipe(
        Clock.sleep.handle((ms) => {
          slept.push(ms);
        }),
      )
      .map((value) => ({ value, slept }));
  });

test("Fail.retry: a failed attempt is cleaned up before the next one starts", () => {
  const events: string[] = [];
  let n = 0;
  const attempt = Kyoot.gen(function* () {
    const id = ++n;
    events.push(`open ${id}`);
    try {
      if (id < 3) yield* Fail.fail("busy");
      return id;
    } finally {
      events.push(`close ${id}`);
    }
  });
  const r = Kyoot.runSync(attempt.pipe(Fail.retry({ times: 5 }), Fail.run, withSleeps));
  assert.deepEqual(r.value, { ok: true, value: 3 });
  assert.deepEqual(events, ["open 1", "close 1", "open 2", "close 2", "open 3", "close 3"]);
});

test("Fail.retry: stops at `times`, at a rejected failure, and at a defect", () => {
  const boom = new Error("boom");
  let calls = 0;
  const failing = Kyoot.sync(() => calls++).flatMap(() => Fail.fail("busy"));
  const run = <S extends Row>(k: Kyoot<unknown, S>) => {
    calls = 0;
    const { value, slept } = Kyoot.runSync(k.pipe(Fail.run, withSleeps) as Kyoot<any>);
    return { exit: value, slept, calls };
  };
  const busy = { ok: false, cause: { _tag: "Fail", error: "busy" } };
  assert.deepEqual(run(failing.pipe(Fail.retry({ times: 2, delay: (n) => 100 * 2 ** n }))), {
    exit: busy,
    slept: [100, 200],
    calls: 3,
  });
  assert.deepEqual(run(failing.pipe(Fail.retry({ times: 2, while: (e) => e !== "busy" }))), {
    exit: busy,
    slept: [],
    calls: 1,
  });
  const dying = Kyoot.sync(() => {
    calls++;
    throw boom;
  });
  assert.deepEqual(run(dying.pipe(Fail.retry({ times: 2 }))), {
    exit: { ok: false, cause: { _tag: "Defect", defect: boom } },
    slept: [],
    calls: 1,
  });
});

test("Fail.mapError: rewrites the failure", () => {
  const r = Kyoot.runSync(
    Fail.fail(404).pipe(
      Fail.mapError((code: number) => `http ${code}`),
      Fail.run,
    ),
  );
  assert.deepEqual(r, { ok: false, cause: { _tag: "Fail", error: "http 404" } });
});
