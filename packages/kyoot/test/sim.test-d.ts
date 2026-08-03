import {
  Clock,
  effect,
  Fail,
  Fiber,
  Kyoot,
  type FailOp,
  type ForkOp,
  type Fiber as FiberRef,
  type InterruptOp,
  type JoinOp,
  type NowOp,
  type Op,
  type OpId,
  type RowsOf,
  type SleepOp,
} from "../src/index.ts";
import * as Sim from "../src/sim/index.ts";

type Expect<T extends true> = T;
type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

class Nope {
  readonly _tag = "Nope";
}

const GetId = Symbol("io/db.get");
const Get = effect<string, number>()(GetId, "io/db.get");
const child = Kyoot.gen(function* () {
  const n = yield* Get("k");
  if (n < 0) yield* Fail.fail(new Nope());
  return n;
});

const forked = Fiber.fork(child);
type _forkValue = Expect<
  Equal<typeof forked extends Kyoot<infer A, any> ? A : never, FiberRef<number, Nope>>
>;
type _forkRows = Expect<
  Equal<RowsOf<typeof forked>, ForkOp | Op<OpId<typeof GetId, "io/db.get">, string, number>>
>;

const joined = forked.flatMap(Fiber.join);
type _joinRows = Expect<
  Equal<
    RowsOf<typeof joined>,
    | ForkOp
    | JoinOp
    | InterruptOp
    | Op<OpId<typeof GetId, "io/db.get">, string, number>
    | FailOp<Nope>
  >
>;
type _joinValue = Expect<Equal<typeof joined extends Kyoot<infer A, any> ? A : never, number>>;

type _sleep = Expect<Equal<RowsOf<ReturnType<typeof Clock.sleep>>, SleepOp>>;
type _now = Expect<Equal<RowsOf<typeof Clock.now>, NowOp>>;

const GetCountId = Symbol("count/get");
const GetCount = effect<void, number>()(GetCountId, "count/get");
const counting = Fiber.fork(GetCount());
type _countRows = Expect<
  Equal<RowsOf<typeof counting>, ForkOp | Op<OpId<typeof GetCountId, "count/get">, void, number>>
>;
const counted = Fiber.fork(GetCount().pipe(GetCount.handle(() => Kyoot.succeed(0))));
type _countHandled = Expect<Equal<RowsOf<typeof counted>, ForkOp>>;
// @ts-expect-error count/get is still unhandled
Sim.run(counting, { seed: 1 });

const ViaId = Symbol("async");
const via = effect<void, number>()(ViaId, "async")();
// @ts-expect-error unhandled effect outside the sim row
Sim.run(via, { seed: 1 });

const answerDb = Get.handle((key) => Kyoot.succeed(key.length));
const r = Sim.run(joined.pipe(answerDb), { seed: 1 });
const _exit: Sim.SimExit<Nope, number> = r.exit;
// @ts-expect-error io/db.get is still unhandled
Sim.run(joined, { seed: 1 });
Sim.run(Clock.sleep(1), { seed: 1 });

const forkedDb = Fiber.fork(Get("k"));
const handled = forkedDb.pipe(answerDb);
type _handledRow = Expect<Equal<RowsOf<typeof handled>, ForkOp>>;
Sim.run(handled, { seed: 1 });

const handledInChild = Fiber.fork(Get("k").pipe(answerDb));
type _childRow = Expect<Equal<RowsOf<typeof handledInChild>, ForkOp>>;
Sim.run(handledInChild, { seed: 1 });
