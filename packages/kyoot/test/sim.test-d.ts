import { effect, Kyoot } from "../src/index.ts";
import * as Fail from "../src/effects/fail.ts";
import * as Var from "../src/effects/var.ts";
import type { Op, RowsOf } from "../src/index.ts";
import * as Sim from "../src/sim/index.ts";
import { Async, Clock, runPromise, type Fiber, type ForkRequest } from "../src/async/index.ts";

type Expect<T extends true> = T;
type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

class Nope {
  readonly _tag = "Nope";
}

const Get = effect<string, number>()("io/db.get");
const child = Kyoot.gen(function* () {
  const n = yield* Get("k");
  if (n < 0) yield* Fail.fail(new Nope());
  return n;
});

// fork types the handle by the child's value and failure, and its unhandled effects surface in the parent.
const forked = Async.fork(child);
type _forkValue = Expect<
  Equal<typeof forked extends Kyoot<infer A, any> ? A : never, Fiber<number, Nope>>
>;
type _forkRows = Expect<Equal<keyof RowsOf<typeof forked>, "fiber/fork" | "io/db.get">>;
type _forkOp = Expect<
  Equal<RowsOf<typeof forked>["fiber/fork"], Op<ForkRequest, Fiber<unknown, unknown>>>
>;

const joined = forked.flatMap(Async.join);
type _joinRows = Expect<
  Equal<
    keyof RowsOf<typeof joined>,
    "fiber/fork" | "fiber/join" | "fiber/interrupt" | "io/db.get" | "fail"
  >
>;
type _joinFail = Expect<Equal<RowsOf<typeof joined>["fail"], Op<Nope, never>>>;
type _joinValue = Expect<Equal<typeof joined extends Kyoot<infer A, any> ? A : never, number>>;

type _sleep = Expect<
  Equal<RowsOf<ReturnType<typeof Clock.sleep>>, { "clock/sleep": Op<number, void> }>
>;
type _now = Expect<Equal<RowsOf<typeof Clock.now>, { "clock/now": Op<void, number> }>>;

// Whatever a forked program leaves unhandled surfaces in the parent's row.
const Count = Var.tag<number>()("count");
const counting = Async.fork(Count.get());
type _countRows = Expect<Equal<keyof RowsOf<typeof counting>, "fiber/fork" | "var/count/get">>;
const counted = Async.fork(Count.get().pipe(Count.run(0)));
type _countHandled = Expect<Equal<keyof RowsOf<typeof counted>, "fiber/fork">>;
// @ts-expect-error var/count/get is still unhandled
Sim.run(counting, { seed: 1 });

// Promise interop can't run in a simulation.
const viaPromise = Async.fromPromise(() => Promise.resolve(1));
// @ts-expect-error Unhandled<"async">
Sim.run(viaPromise, { seed: 1 });

// Handlers cross forks automatically and satisfy both runPromise and Sim.run.
const answerDb = Get.handle((key) => key.length);
const r = Sim.run(joined.pipe(answerDb), { seed: 1 });
const _exit: Sim.SimExit<Nope, number> = r.exit;
// @ts-expect-error io/db.get is still unhandled
Sim.run(joined, { seed: 1 });
Sim.run(Clock.sleep(1), { seed: 1 });

const forkedDb = Async.fork(Get("k"));
const handled = forkedDb.pipe(answerDb);
type _handledKeys = Expect<Equal<keyof RowsOf<typeof handled>, "fiber/fork">>;
runPromise(handled);
Sim.run(handled, { seed: 1 });

// Handled inside the child, nothing is left over either.
const handledInChild = Async.fork(Get("k").pipe(answerDb));
type _childKeys = Expect<Equal<keyof RowsOf<typeof handledInChild>, "fiber/fork">>;
runPromise(handledInChild);
