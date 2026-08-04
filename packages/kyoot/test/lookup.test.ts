import assert from "node:assert/strict";
import { test } from "node:test";
import { effect, Fail, Fiber, Kyoot, op } from "../src/index.ts";
import * as Sim from "../src/sim/index.ts";

const {
  ask: Ask,
  other: Other,
  poke: Poke,
} = effect("test", {
  ask: op<string, string>(),
  other: op<string, string>(),
  poke: op<void, string>(),
});

const answer = (name: string) => Ask.handle((q) => `${q}@${name}`);

test("an op from handler code skips every handler between that handler and the op", () => {
  const program = Poke().pipe(
    Ask.handle((q) => `${q}@masked`),
    Other.handle((q) => `${q}@masked`),
    Poke.handle(() =>
      Kyoot.gen(function* () {
        return `${yield* Ask("a")} ${yield* Other("o")}`;
      }),
    ),
    answer("outer"),
    Other.handle((q) => `${q}@outer`),
  );
  assert.equal(Kyoot.runSync(program), "a@outer o@outer");
});

test("handler code nested in handler code skips both masked regions", () => {
  const program = Poke().pipe(
    answer("inner"),
    Poke.handle(() => Other("o")),
    answer("middle"),
    Other.handle(() => Ask("a")),
    answer("outer"),
  );
  assert.equal(Kyoot.runSync(program), "a@outer");
});

test("an op performed inside its own handler goes to the next handler it can see", () => {
  const seen: string[] = [];
  const tag = (name: string) => Ask.handle((q) => (seen.push(name), Ask(`${q}>${name}`)));
  const program = Poke().pipe(
    tag("hidden"),
    Poke.handle(() => Ask("p")),
    tag("visible"),
    tag("outer"),
    answer("last"),
  );
  assert.equal(Kyoot.runSync(program), "p>visible>outer@last");
  assert.deepEqual(seen, ["visible", "outer"]);
});

test("a group is one handler: its ops don't reach each other from inside it", () => {
  const Pair = effect("pair", { left: op<void, string>(), right: op<void, string>() });
  const both = Kyoot.gen(function* () {
    return [yield* Pair.left(), yield* Pair.right()];
  });
  const crossed = Pair.handle({
    left: () => Pair.right().map((s) => `left asked for ${s}`),
    right: () => Pair.left().map((s) => `right asked for ${s}`),
  });
  const outer = Pair.handle({ left: () => "outer left", right: () => "outer right" });
  assert.deepEqual(Kyoot.runSync(both.pipe(crossed, outer)), [
    "left asked for outer right",
    "right asked for outer left",
  ]);
});

test("a handler that finished no longer answers ops performed after it", () => {
  const program = Kyoot.gen(function* () {
    const inside = yield* Ask("a").pipe(answer("inner"));
    const after = yield* Ask("b");
    return [inside, after];
  }).pipe(answer("outer"));
  assert.deepEqual(Kyoot.runSync(program), ["a@inner", "b@outer"]);
});

test("resuming after the handler's own nested handlers unwound reaches the original handlers", () => {
  const program = Kyoot.gen(function* () {
    const first = yield* Poke();
    return [first, yield* Ask("after")];
  }).pipe(
    Poke.handle(() =>
      Kyoot.gen(function* () {
        return yield* Ask("scratch").pipe(answer("scratch"));
      }),
    ),
    answer("outer"),
  );
  assert.deepEqual(Kyoot.runSync(program), ["scratch@scratch", "after@outer"]);
});

test("a handler aborted by a failure no longer answers after the catch", () => {
  const program = Kyoot.gen(function* () {
    const caught = yield* Kyoot.gen(function* () {
      yield* Ask("before");
      return yield* Fail.fail("boom");
    }).pipe(
      answer("inner"),
      Fail.catchAll((e: string) => e),
    );
    return [caught, yield* Ask("after")];
  }).pipe(answer("outer"));
  assert.deepEqual(Kyoot.runSync(program), ["boom", "after@outer"]);
});

test("cancel mid-stack: cleanup sees only the handlers still below it", () => {
  const seen: string[] = [];
  const program = Kyoot.gen(function* () {
    try {
      yield* Kyoot.gen(function* () {
        try {
          yield* Other("stop");
        } finally {
          seen.push(yield* Ask("inner cleanup"));
        }
      }).pipe(answer("inner"));
    } finally {
      seen.push(yield* Ask("outer cleanup"));
    }
  }).pipe(answer("outer"));
  const step = Kyoot.step(program);
  assert.equal(step.done, false);
  if (!step.done) step.cancel();
  assert.deepEqual(seen, ["inner cleanup@inner", "outer cleanup@outer"]);
});

test("a fiber forked from handler code is handled by its own handlers", () => {
  const program = Poke().pipe(
    answer("masked"),
    Poke.handle(() =>
      Kyoot.gen(function* () {
        const fiber = yield* Fiber.fork(Ask("fiber").pipe(answer("fiber")));
        return yield* Fiber.join(fiber);
      }),
    ),
    answer("outer"),
  );
  assert.deepEqual(Sim.run(program, { seed: 0 }).exit, { ok: true, value: "fiber@fiber" });
});
