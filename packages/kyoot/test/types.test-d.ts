import { FiberOps } from "../src/fiber.ts";
import {
  Clock,
  effect,
  Fail,
  Fiber,
  Kyoot,
  op,
  Random,
  Timeout,
  type Exit,
  type FailOp,
  type Interrupted,
  type Op,
  type OpsOf,
  type Resume,
  type Row,
  type RowOf,
  type ValueOf,
} from "../src/index.ts";
import * as Journal from "../src/journal.ts";
import * as Sim from "../src/sim/index.ts";

type Expect<T extends true> = T;
/** Exact. Assignability in both directions would take `any` for anything. */
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

class NotFound {
  readonly _tag = "NotFound";
  readonly key: string = "";
}
class Denied {
  readonly _tag = "Denied";
}

const Db = effect("db", {
  get: op<string, number>(),
  set: op<{ key: string; value: number }>(),
  find: op<string, number, NotFound>(),
  ping: op(),
});
const Log = effect("log", { write: op<string>() });
type Get = Op<"db/get", string, number>;
type Set = Op<"db/set", { key: string; value: number }, void>;
type Find = Op<"db/find", string, number, NotFound>;
type Ping = Op<"db/ping", void, void>;
type Write = Op<"log/write", string, void>;
type Sleep = Op<"clock/sleep", number, void>;

// Performing an op adds it to the row, and handling it takes it out.

const copy = Kyoot.gen(function* () {
  const value = yield* Db.get("a");
  yield* Db.set({ key: "b", value });
  return value > 0;
});
type _copyRow = Expect<Equal<RowOf<typeof copy>, Get | Set>>;
type _copyValue = Expect<Equal<ValueOf<typeof copy>, boolean>>;
type _find = Expect<Equal<ReturnType<typeof Db.find>, Kyoot<number, Find | FailOp<NotFound>>>>;
type _ping = Expect<Equal<ReturnType<typeof Db.ping>, Kyoot<void, Ping>>>;
type _db = Expect<Equal<OpsOf<typeof Db>, Get | Set | Find | Ping>>;
type _get = Expect<Equal<OpsOf<typeof Db.get>, Get>>;
type _random = Expect<Equal<OpsOf<typeof Random>, Op<"random/next", void, number>>>;

const plain = Kyoot.defer(() => 1);
type _plain = Expect<Equal<typeof plain, Kyoot<number>>>;
const _one: number = Kyoot.runSync(plain);

const throwing = plain.flatMap(() => {
  throw new Error();
});
type _throwing = Expect<Equal<typeof throwing, Kyoot<never>>>;

const cleaned = plain.pipe(
  Kyoot.ensuring(() => Clock.sleep(1)),
  Kyoot.ensuring(() => {}),
);
type _cleaned = Expect<Equal<typeof cleaned, Kyoot<number, Sleep>>>;

// @ts-expect-error db/get and db/set are not handled
Kyoot.runSync(copy);
// @ts-expect-error neither is the failure
Kyoot.runSync(Fail.fail(new NotFound()));
// @ts-expect-error the payload is a string
Db.get(1);
// @ts-expect-error a program is run with `yield*`, and a `yield` alone is a mistake
Kyoot.gen(function* () {
  yield Db.ping();
});
// @ts-expect-error a row holds ops, not payloads
type _bareRow = Kyoot<number, NotFound>;
const _widens: Kyoot<number, Get | FailOp<NotFound>> = Kyoot.succeed(1);

// Handlers.

const gets = copy.pipe(Db.get.handle((key) => key.length));
type _gets = Expect<Equal<typeof gets, Kyoot<boolean, Set>>>;
const layered = copy.pipe(Db.get.handle((key) => (key === "hot" ? 1 : Db.get(key))));
type _layered = Expect<Equal<RowOf<typeof layered>, Get | Set>>;
const noisy = copy.pipe(
  Db.handle({
    *get(key) {
      yield* Log.write(key);
      return 1;
    },
    set: ({ value }) => Clock.sleep(value),
  }),
);
type _noisy = Expect<Equal<typeof noisy, Kyoot<boolean, Write | Sleep>>>;

// @ts-expect-error db/get answers with a number
Db.get.handle(() => "one");
// @ts-expect-error not with a promise of one
Db.get.handle(async () => 1);
// @ts-expect-error the payload is a string
Db.get.handle((_key: number) => 1);

Db.find.handle((key) => (key === "" ? Fail.fail(new NotFound()) : 1));
// @ts-expect-error whoever performs db/get was never told that it can fail
Db.get.handle(() => Fail.fail("down"));
// @ts-expect-error db/find doesn't declare this failure
Db.find.handle(() => Fail.fail(new Denied()));

const Plan = effect("plan", { make: op<void, Kyoot<number>>(), any: op<void, any>() });
Plan.make.handle(() => Kyoot.succeed(Kyoot.succeed(5)));
// @ts-expect-error returned like this, it would be run, and answer with its number
Plan.make.handle(() => Kyoot.succeed(5));
Plan.any.handle(() => 5);

// Groups.

// @ts-expect-error db has no op called gett
Db.handle({ get: () => 1, gett: () => 1 });
// @ts-expect-error db/get answers with a number
Db.handle({ get: () => "one" });
// @ts-expect-error db/get doesn't declare a failure
Db.handle({ get: () => Fail.fail("down") });
// @ts-expect-error the group's own `handle` has that name
effect("bad", { handle: op() });

// Names. An op that is declared twice is the same op, unless the declarations disagree.

const Low = effect("pick", { one: op<"low", 1>() });
const High = effect("pick", { one: op<"high", string>() });
const again = effect("pick", { one: op<"low", 1>() });
Kyoot.runSync(Low.one("low").pipe(again.one.handle(() => 1)));
const picks = Low.one("low").flatMap(() => High.one("high"));
const picked = picks.pipe(
  Low.one.handle(() => 1),
  High.one.handle(() => "three"),
);
// @ts-expect-error whichever handler is innermost would be given both
Kyoot.runSync(picked);

// Control.

const stopped = copy.pipe(Db.get.control(() => "stopped" as const));
type _stopped = Expect<Equal<typeof stopped, Kyoot<boolean | "stopped", Set>>>;
const failed = copy.pipe(Db.get.control(() => Fail.fail(new Denied())));
type _failed = Expect<Equal<RowOf<typeof failed>, Set | FailOp<Denied>>>;
Db.find.control((_, resume) => resume.with(Fail.fail(new NotFound())));
// @ts-expect-error db/find doesn't declare this failure
Db.find.control((_, resume) => resume.with(Fail.fail(new Denied())));
// @ts-expect-error the program knows nothing of an effect at the op
Db.find.control((_, resume) => resume.with(Log.write("x").map(() => 1)));
// @ts-expect-error db/get is answered with a number
Db.get.control((_, resume: Resume<string>) => resume("one"));

// Failures. In a pipe, a callback is given the error the program fails with.

const lookup = Kyoot.gen(function* () {
  const value = yield* Db.find("a");
  if (value < 0) yield* Fail.fail(new Denied());
  return value;
}).pipe(Db.find.handle(() => 1));
type _lookup = Expect<Equal<RowOf<typeof lookup>, FailOp<NotFound> | FailOp<Denied>>>;
type _exit = Expect<Equal<ValueOf<ReturnType<typeof runLookup>>, Exit<number, NotFound | Denied>>>;
const runLookup = () => Fail.run(lookup);

const all = lookup.pipe(Fail.catchAll((error) => error._tag));
type _all = Expect<Equal<typeof all, Kyoot<number | "NotFound" | "Denied">>>;
const tagged = lookup.pipe(Fail.catchTag("NotFound", (error) => error.key));
type _tagged = Expect<Equal<typeof tagged, Kyoot<number | string, FailOp<Denied>>>>;
const mapped = lookup.pipe(Fail.mapError((error) => error._tag));
type _mapped = Expect<Equal<RowOf<typeof mapped>, FailOp<"NotFound" | "Denied">>>;
const retried = lookup.pipe(Fail.retry({ times: 3 }));
type _retried = Expect<Equal<RowOf<typeof retried>, FailOp<NotFound> | FailOp<Denied> | Sleep>>;
type _thrown = Expect<
  Equal<ReturnType<typeof Fail.orThrow<number, FailOp<Denied>>>, Kyoot<number>>
>;

// @ts-expect-error the program doesn't fail with a string
lookup.pipe(Fail.catchAll((error: string) => error));
// @ts-expect-error it doesn't fail only with NotFound
lookup.pipe(Fail.mapError((error: NotFound) => error.key));
// @ts-expect-error NotFound has a string for a key
lookup.pipe(Fail.catchTag("NotFound", (e: { _tag: "NotFound"; key: number }) => e.key));

// On its own a callback says what it takes, and that is checked where it is used.
const orKey = Fail.catchAll((error: NotFound) => error.key);
const _key: string | number = Kyoot.runSync(
  Db.find("a").pipe(
    orKey,
    Db.find.handle(() => 1),
  ),
);
// @ts-expect-error the program also fails with Denied
lookup.pipe(orKey);

// Wrappers for programs whose row isn't known yet.
const withDb = <A, S extends Row>(k: Kyoot<A, S>) =>
  k.pipe(Db.handle({ get: () => 1, set: () => {} }));
const orNull = <A, S extends Row>(k: Kyoot<A, S>) => k.pipe(Fail.catchAll(() => null));
const _wrapped: boolean | null = Kyoot.runSync(copy.pipe(withDb, orNull));

// Fibers.

const forked = Fiber.fork(lookup.flatMap((n) => Log.write(`${n}`).map(() => n)));
type Fork = OpsOf<typeof FiberOps.fork>;
type _forked = Expect<Equal<typeof forked, Kyoot<Fiber<number, NotFound | Denied>, Fork | Write>>>;
const joined = forked.flatMap(Fiber.join);
type _joinedValue = Expect<Equal<ValueOf<typeof joined>, number>>;
type _joinedFails = Expect<
  Equal<Extract<RowOf<typeof joined>, { key: "fail" }>, FailOp<NotFound | Denied>>
>;
const waited = forked.flatMap(Fiber.wait);
type _waited = Expect<Equal<ValueOf<typeof waited>, Exit<number, NotFound | Denied, Interrupted>>>;

const both = Fiber.all([Db.get("a"), Log.write("b"), Fail.fail(new Denied())]);
type _both = Expect<Equal<ValueOf<typeof both>, [number, void, never]>>;
type _bothRow = Expect<
  Equal<Exclude<RowOf<typeof both>, OpsOf<typeof FiberOps>>, Get | Write | FailOp<Denied>>
>;
const many = Fiber.all(["a", "b"].map((key) => Db.get(key)));
type _many = Expect<Equal<ValueOf<typeof many>, number[]>>;
const raced = Fiber.race([Db.get("a"), Kyoot.succeed("b")]);
type _raced = Expect<Equal<ValueOf<typeof raced>, number | string>>;
const timed = Fiber.timeout(100, Db.get("a"));
type _timed = Expect<
  Equal<Exclude<RowOf<typeof timed>, OpsOf<typeof FiberOps>>, Get | Sleep | FailOp<Timeout>>
>;

// Stepping. The key tells which op is waiting, and so what it sent and what it takes.

for (const step of [Kyoot.step(Db.find("a").flatMap(() => Db.get("b"))), Journal.step(copy)]) {
  if (step.done) continue;
  type _cancelled = Expect<
    Equal<Extract<ReturnType<typeof step.cancel>, { done: true }>["value"], undefined>
  >;
  switch (step.key) {
    case "db/find": {
      type _payload = Expect<Equal<typeof step.payload, string>>;
      step.fail(new NotFound());
      // @ts-expect-error db/find doesn't declare this failure
      step.fail(new Denied());
      const next = step.resume(1);
      // The ops that are left are still in reach.
      if (!next.done && next.key === "db/get") next.resume(2);
      break;
    }
    case "db/get":
      step.resume(1);
      // @ts-expect-error db/get answers with a number
      step.resume("one");
      // @ts-expect-error db/get doesn't declare a failure
      step.fail("down");
      break;
    case "db/set":
      step.resume();
      break;
    case "fail":
      type _error = Expect<Equal<typeof step.payload, NotFound>>;
      // @ts-expect-error nothing can answer a failure
      step.resume(undefined);
      break;
    default: {
      const _exhaustive: never = step;
    }
  }
}

// The simulator answers fibers, time and randomness, and collects failures. It needs handlers for
// the rest.

const simulated = Sim.run(joined.pipe(Log.write.handle(() => {})), { seed: 1 });
type _simulated = Expect<Equal<typeof simulated.exit, Sim.SimExit<number, NotFound | Denied>>>;
Sim.run(Fiber.all([Clock.sleep(1), Random.next(), Fiber.yieldNow()]), { seed: 1 });
// @ts-expect-error log/write is not handled
Sim.run(joined, { seed: 1 });
