import {
  Clock,
  effect,
  Fail,
  Fiber,
  Kyoot,
  type Fiber as FiberRef,
  type ForkRequest,
  type Op,
  type RowsOf,
} from "../src/index.ts";
import * as Sim from "../src/sim/index.ts";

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

const forked = Fiber.fork(child);
type _forkValue = Expect<
  Equal<typeof forked extends Kyoot<infer A, any> ? A : never, FiberRef<number, Nope>>
>;
type _forkRows = Expect<Equal<keyof RowsOf<typeof forked>, "fiber/fork" | "io/db.get">>;
type _forkOp = Expect<
  Equal<RowsOf<typeof forked>["fiber/fork"], Op<ForkRequest, FiberRef<unknown, unknown>>>
>;

const joined = forked.flatMap(Fiber.join);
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

const GetCount = effect<void, number>()("count/get");
const counting = Fiber.fork(GetCount());
type _countRows = Expect<Equal<keyof RowsOf<typeof counting>, "fiber/fork" | "count/get">>;
const counted = Fiber.fork(GetCount().pipe(GetCount.handle(() => Kyoot.succeed(0))));
type _countHandled = Expect<Equal<keyof RowsOf<typeof counted>, "fiber/fork">>;
// @ts-expect-error count/get is still unhandled
Sim.run(counting, { seed: 1 });

const via = effect<void, number>()("async")();
// @ts-expect-error Unhandled<"async">
Sim.run(via, { seed: 1 });

const answerDb = Get.handle((key) => Kyoot.succeed(key.length));
const r = Sim.run(joined.pipe(answerDb), { seed: 1 });
const _exit: Sim.SimExit<Nope, number> = r.exit;
// @ts-expect-error io/db.get is still unhandled
Sim.run(joined, { seed: 1 });
Sim.run(Clock.sleep(1), { seed: 1 });

const forkedDb = Fiber.fork(Get("k"));
const handled = forkedDb.pipe(answerDb);
type _handledKeys = Expect<Equal<keyof RowsOf<typeof handled>, "fiber/fork">>;
Sim.run(handled, { seed: 1 });

const handledInChild = Fiber.fork(Get("k").pipe(answerDb));
type _childKeys = Expect<Equal<keyof RowsOf<typeof handledInChild>, "fiber/fork">>;
Sim.run(handledInChild, { seed: 1 });
