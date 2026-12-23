import assert from "node:assert/strict";
import { test } from "node:test";
import { Fail, Kyoot } from "../src/index.ts";

const boom = new Error("boom");
const throws = (): never => {
  throw boom;
};

test("map keeps a returned program as a value, and flatMap runs it", () => {
  const next = (n: number) => Kyoot.succeed(n + 1);
  assert.equal(Kyoot.runSync(Kyoot.succeed(1).flatMap(next)), 2);
  assert.equal(Kyoot.runSync(Kyoot.runSync(Kyoot.succeed(1).map(next))), 2);
});

test("a program can run many times and inside others, and starts over each time", () => {
  const counter = Kyoot.defer(() => {
    let n = 0;
    const count = Kyoot.defer(() => ++n);
    return count.flatMap(() => count);
  });
  const twice = Kyoot.gen(function* () {
    return [yield* counter, yield* counter];
  });
  assert.deepEqual(Kyoot.runSync(twice), [2, 2]);
  assert.deepEqual(Kyoot.runSync(twice), [2, 2]);
});

test("a program can be very long, or very deep", () => {
  let long = Kyoot.succeed(0);
  for (let i = 0; i < 100_000; i++) long = long.map((n) => n + 1);
  assert.equal(Kyoot.runSync(long), 100_000);

  const deep = (n: number): Kyoot<number> =>
    Kyoot.gen(function* () {
      return n === 0 ? 0 : 1 + (yield* deep(n - 1));
    });
  assert.equal(Kyoot.runSync(deep(100_000)), 100_000);
});

test("what a callback throws, the program throws", () => {
  const one = Kyoot.succeed(1);
  const programs = {
    map: one.map(throws),
    flatMap: one.flatMap(throws),
    defer: Kyoot.defer(throws),
    ensuring: one.pipe(Kyoot.ensuring(throws)),
    gen: Kyoot.gen(function* () {
      yield* one;
      throws();
    }),
  };
  for (const [name, program] of Object.entries<Kyoot<unknown>>(programs)) {
    assert.throws(
      () => Kyoot.runSync(program),
      (e) => e === boom,
      name,
    );
  }
});

test("what a program throws can be caught, and is not a failure", () => {
  const dies = Kyoot.defer(throws);
  const caught = dies.pipe(Kyoot.catchDefect((defect) => defect));
  assert.equal(Kyoot.runSync(caught), boom);
  const tried = Kyoot.gen(function* () {
    try {
      yield* dies;
    } catch (error) {
      return error;
    }
  });
  assert.equal(Kyoot.runSync(tried), boom);
  const failure = Fail.fail("no").pipe(
    Kyoot.catchDefect(() => "caught"),
    Fail.run,
  );
  assert.deepEqual(Kyoot.runSync(failure), { ok: false, cause: { _tag: "Fail", error: "no" } });
});

test("a callback that should have returned a program is an error, which can be caught too", () => {
  for (const value of [undefined, null, 5, "text"]) {
    const message = `expected a Kyoot program, got ${value}`;
    let cleanedUp = false;
    const flatMap = Kyoot.succeed(1)
      .flatMap((() => value) as never)
      .pipe(Kyoot.ensuring(() => (cleanedUp = true)));
    assert.throws(() => Kyoot.runSync(flatMap), { name: "TypeError", message });
    assert.ok(cleanedUp);

    const yields = Kyoot.gen(function* () {
      try {
        yield value as never;
      } catch (error) {
        return (error as Error).message;
      }
    });
    assert.equal(Kyoot.runSync(yields), message);
  }
});
