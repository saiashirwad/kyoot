import assert from "node:assert/strict";
import { test } from "node:test";
import { Clock, Fail, Kyoot, type Row } from "../src/index.ts";
import { collect, makeVar } from "./support.ts";

const boom = new Error("boom");
const die = Kyoot.defer((): never => {
  throw boom;
});
const failed = (error: unknown) => ({ ok: false, cause: { _tag: "Fail", error } });
const defect = { ok: false, cause: { _tag: "Defect", defect: boom } };

class NotFound {
  readonly _tag = "NotFound";
}
class Denied {
  readonly _tag = "Denied";
}

test("run ends with an exit: a value, a failure, or a defect", () => {
  assert.deepEqual(Kyoot.runSync(Fail.run(Kyoot.succeed(42))), { ok: true, value: 42 });
  assert.deepEqual(Kyoot.runSync(Fail.run(Fail.fail("no"))), failed("no"));
  assert.deepEqual(Kyoot.runSync(Fail.run(die)), defect);
});

test("fromExit ends the way the exit says", () => {
  for (const program of [Kyoot.succeed(42), Fail.fail("no"), die] as Kyoot<unknown>[]) {
    const exit = Kyoot.runSync(Fail.run(program));
    const again = Kyoot.defer(() => Fail.fromExit(exit));
    assert.deepEqual(Kyoot.runSync(Fail.run(again)), exit);
  }
});

test("catchAll recovers from failures, but not from defects", () => {
  const recovered = Fail.fail("no").pipe(Fail.catchAll((error) => `caught ${error}`));
  assert.equal(Kyoot.runSync(recovered), "caught no");
  const dies = die.pipe(
    Fail.catchAll(() => "recovered"),
    Fail.run,
  );
  assert.deepEqual(Kyoot.runSync(dies), defect);
});

test("catchTag recovers from failures with a tag, and passes on the others", () => {
  const recover = (error: unknown) =>
    Kyoot.runSync(
      Fail.fail(error).pipe(
        Fail.catchTag("NotFound", () => "recovered"),
        Fail.run,
      ),
    );
  assert.deepEqual(recover(new NotFound()), { ok: true, value: "recovered" });
  for (const error of [new Denied(), "text", null, undefined]) {
    assert.deepEqual(recover(error), failed(error));
  }
});

test("mapError changes the failure, and orThrow makes it a defect", () => {
  const mapped = Fail.fail(404).pipe(Fail.mapError((code) => `http ${code}`));
  assert.deepEqual(Kyoot.runSync(Fail.run(mapped)), failed("http 404"));
  assert.deepEqual(Kyoot.runSync(Fail.fail(boom).pipe(Fail.orThrow, Fail.run)), defect);
});

test("what is inside a handler of state is lost with a failure, and what is outside is kept", () => {
  const Total = makeVar<number>()("total");
  const program = Total.update((n) => n + 10).flatMap(() => Fail.fail("out of stock"));
  assert.deepEqual(Kyoot.runSync(program.pipe(Fail.run, Total.run(0))), [
    failed("out of stock"),
    10,
  ]);
  assert.deepEqual(Kyoot.runSync(program.pipe(Total.run(0), Fail.run)), failed("out of stock"));
});

const slept = <A, S extends Row>(k: Kyoot<A, S>) => k.pipe(Fail.run, collect(Clock.sleep));

test("retry cleans up a failed attempt before it starts the next", () => {
  const log: string[] = [];
  let n = 0;
  const attempt = Kyoot.gen(function* () {
    const id = ++n;
    log.push(`open ${id}`);
    try {
      if (id < 3) yield* Fail.fail("busy");
      return id;
    } finally {
      log.push(`close ${id}`);
    }
  });
  const [exit] = Kyoot.runSync(slept(attempt.pipe(Fail.retry({ times: 5 }))));
  assert.deepEqual(exit, { ok: true, value: 3 });
  assert.deepEqual(log, ["open 1", "close 1", "open 2", "close 2", "open 3", "close 3"]);
});

test("retry gives up after so many times, on a failure it shouldn't retry, and on a defect", () => {
  const attempts = (k: Kyoot<unknown, any>, policy: Fail.RetryPolicy) => {
    let calls = 0;
    const attempt = Kyoot.defer(() => calls++).flatMap(() => k as Kyoot<unknown>);
    const [exit, sleeps] = Kyoot.runSync(slept(attempt.pipe(Fail.retry(policy))));
    return { exit, sleeps, calls };
  };
  const busy = Fail.fail("busy");
  assert.deepEqual(attempts(busy, { times: 2, delay: (n) => 100 * 2 ** n }), {
    exit: failed("busy"),
    sleeps: [100, 200],
    calls: 3,
  });
  assert.deepEqual(attempts(busy, { times: 1 }), { exit: failed("busy"), sleeps: [0], calls: 2 });
  const once = { sleeps: [], calls: 1 };
  assert.deepEqual(attempts(busy, { times: 2, while: (error) => error !== "busy" }), {
    exit: failed("busy"),
    ...once,
  });
  assert.deepEqual(attempts(die, { times: 2 }), { exit: defect, ...once });
});
