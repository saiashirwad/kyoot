import assert from "node:assert/strict";
import { test } from "node:test";
import { drive } from "../examples/step.ts";
import { effect, Fail, Kyoot, op } from "../src/index.ts";
import { pending } from "./support.ts";

const Ask = effect("ask", {
  number: op<string, number, "refused">(),
  tidy: op<string>(),
  stop: op<void, never>(),
});

const cancelled = { done: true, value: undefined };

test("a step tells what is asked for, and takes the answer", () => {
  const sum = Kyoot.gen(function* () {
    return (yield* Ask.number("a")) + (yield* Ask.number("b"));
  });
  const first = pending(Kyoot.step(sum));
  assert.deepEqual([first.key, first.payload], ["ask/number", "a"]);
  assert.ok(first.key === "ask/number");
  const second = pending(first.resume(1));
  assert.deepEqual([second.key, second.payload], ["ask/number", "b"]);
  assert.ok(second.key === "ask/number");
  assert.deepEqual(second.resume(2), { done: true, value: 3 });
  assert.deepEqual(Kyoot.step(Kyoot.succeed(1)), { done: true, value: 1 });
});

test("an op can also be failed, or made to throw", () => {
  const boom = new Error("boom");
  const program = Kyoot.gen(function* () {
    try {
      return yield* Ask.number("n");
    } catch (error) {
      return error;
    }
  }).pipe(Fail.catchAll((error) => `was ${error}`));
  const step = () => pending(Kyoot.step(program));
  assert.deepEqual(step().fail("refused"), { done: true, value: "was refused" });
  assert.deepEqual(step().raise(boom), { done: true, value: boom });
  assert.throws(
    () => pending(Kyoot.step(Ask.tidy("n"))).raise(boom),
    (e) => e === boom,
  );
});

test("a step can be used once, and disposing of it after that leaves the program alone", () => {
  const program = Ask.tidy("desk").flatMap(() => Ask.tidy("floor").map(() => "tidied"));
  const first = pending(Kyoot.step(program));
  const second = pending(first.resume());
  for (const again of [first.resume, first.raise, first.cancel]) {
    assert.throws(() => again(undefined), /step already used/);
  }
  first[Symbol.dispose]();
  assert.deepEqual(second.resume(), { done: true, value: "tidied" });

  const disposed = pending(Kyoot.step(program));
  disposed[Symbol.dispose]();
  disposed[Symbol.dispose]();
  assert.throws(() => disposed.resume(), /step already used/);
});

test("cleanup may ask for things: cancel waits for the answer, and dispose doesn't", () => {
  const log: string[] = [];
  const inner = Kyoot.gen(function* () {
    try {
      yield* Ask.tidy("work");
    } finally {
      log.push("inner");
      yield* Ask.tidy("socket");
      log.push("tidied");
    }
  });
  const program = inner.pipe(Kyoot.ensuring(() => log.push("outer")));
  const cleanup = pending(pending(Kyoot.step(program)).cancel());
  assert.deepEqual([cleanup.payload, log], ["socket", ["inner"]]);
  assert.deepEqual(cleanup.resume(), cancelled);
  assert.deepEqual(log, ["inner", "tidied", "outer"]);

  log.length = 0;
  pending(Kyoot.step(program))[Symbol.dispose]();
  assert.deepEqual(log, ["inner", "outer"]);
});

test("cleanup that is cut short stays that way, and an error in it isn't lost", () => {
  const log: string[] = [];
  const recovers = Ask.tidy("desk").pipe(
    Kyoot.ensuring(() => Fail.fail("no")),
    Fail.catchAll(() => log.push("carried on")),
  );
  pending(Kyoot.step(Ask.tidy("work").pipe(Kyoot.ensuring(() => recovers))))[Symbol.dispose]();
  assert.deepEqual(log, []);

  const boom = new Error("boom");
  const program = Ask.tidy("work").pipe(
    Kyoot.ensuring((): never => {
      throw boom;
    }),
    Kyoot.ensuring(() => Ask.tidy("desk")),
  );
  assert.throws(
    () => pending(Kyoot.step(program))[Symbol.dispose](),
    (e) => e === boom,
  );
});

test("a cancelled program is over, even if its cleanup ends up in one of its own handlers", () => {
  const work = Ask.tidy("work");
  const programs = [
    Fail.run(work.pipe(Kyoot.ensuring(() => Fail.fail("no")))),
    work.pipe(
      Kyoot.ensuring(() => Ask.stop()),
      Ask.stop.control(() => "stopped"),
    ),
  ];
  for (const program of programs as Array<typeof work>) {
    const carriesOn = program.flatMap(() => Ask.tidy("more work"));
    assert.deepEqual(pending(Kyoot.step(carriesOn)).cancel(), cancelled);
  }

  let recovered: unknown;
  const recovers = Fail.run(Fail.fail("no")).map((exit) => (recovered = exit.ok));
  const program = work.pipe(Kyoot.ensuring(() => recovers));
  assert.deepEqual(pending(Kyoot.step(program)).cancel(), cancelled);
  assert.equal(recovered, false, "a handler inside the cleanup still works");
});

test("the example: events drive a checkout, which closes however it ends", () => {
  const add = { type: "add", sku: "book" } as const;
  const runs = [
    [[add, { type: "add", sku: "pen" }, { type: "pay" }, { type: "paid" }], "paid for book, pen"],
    [[add, { type: "cancel" }, { type: "pay" }], "cancelled"],
    [[add], "abandoned"],
  ] as const;
  for (const [events, outcome] of runs) {
    const log: string[] = [];
    assert.equal(drive(events, log), outcome);
    assert.deepEqual(log, ["closed"]);
  }
});
