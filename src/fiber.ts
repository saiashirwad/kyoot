import { Clock } from "./clock.ts";
import { effect, op, type OpsOf } from "./effect.ts";
import * as Fail from "./fail.ts";
import type { Exit, Interrupted } from "./fail.ts";
import { gen, halt, type AnyKyoot, type Kyoot, type RowOf, type ValueOf } from "./program.ts";
import type { FailRow, FailureOf, Row, WithoutFail } from "./row.ts";

export interface Fiber<out A, out E = never> {
  readonly id: number;
  readonly name: string;
  readonly _ends?: readonly [A, E];
}

type AnyFiber = Fiber<unknown, unknown>;
export type FiberExit<A = unknown, E = unknown> = Exit<A, E, Interrupted>;

export const FiberOps = effect("fiber", {
  fork: op<{ readonly program: AnyKyoot; readonly name: string | undefined }, AnyFiber>(),
  first: op<ReadonlyArray<AnyFiber>, readonly [fiber: AnyFiber, exit: FiberExit]>(),
  interrupt: op<ReadonlyArray<AnyFiber>>(),
  stop: op<void, never>(),
  yieldNow: op(),
});

type Fibers = OpsOf<typeof FiberOps>;
type Forks = OpsOf<typeof FiberOps.fork>;
type Waits = OpsOf<typeof FiberOps.first>;
type Stops = OpsOf<typeof FiberOps.stop>;

/**
 * Starts a fiber. The handlers around the fork answer its ops, and whoever joins it gets its
 * failure. It is interrupted if it is still running when the fiber that forked it ends, or when a
 * program with a `control` that it was forked in does.
 */
const fork = <A, S extends Row>(
  program: Kyoot<A, S>,
  options: { readonly name?: string } = {},
): Kyoot<Fiber<A, FailureOf<S>>, Forks | WithoutFail<S>> =>
  FiberOps.fork({ program, name: options.name }) as never;

const wait = <A, E>(fiber: Fiber<A, E>): Kyoot<FiberExit<A, E>, Waits> =>
  FiberOps.first([fiber]).map(([, exit]) => exit) as never;

const endLike = <A, E>(exit: FiberExit<A, E>): Kyoot<A, Stops | FailRow<E>> =>
  !exit.ok && exit.cause._tag === "Interrupted" ? halt : Fail.fromExit(exit as Exit<A, E>);

const join = <A, E>(fiber: Fiber<A, E>): Kyoot<A, Waits | Stops | FailRow<E>> =>
  wait(fiber).flatMap((exit) => endLike(exit));

const race = <const Ks extends ReadonlyArray<AnyKyoot>>(
  programs: Ks,
  { names = [] }: { readonly names?: ReadonlyArray<string> } = {},
): Kyoot<ValueOf<Ks[number]>, Fibers | RowOf<Ks[number]>> =>
  gen(function* () {
    const fibers: AnyFiber[] = [];
    for (const [i, program] of programs.entries()) {
      fibers.push(yield* fork(program, { name: names[i] }));
    }
    const [, exit] = yield* FiberOps.first(fibers);
    yield* FiberOps.interrupt(fibers);
    return yield* endLike(exit);
  }) as never;

const all = <const Ks extends ReadonlyArray<AnyKyoot>>(
  programs: Ks,
  options: { readonly concurrency?: number; readonly names?: ReadonlyArray<string> } = {},
): Kyoot<{ -readonly [K in keyof Ks]: ValueOf<Ks[K]> }, Fibers | RowOf<Ks[number]>> =>
  gen(function* () {
    const { concurrency = Infinity, names = [] } = options;
    const values: unknown[] = [];
    const running = new Map<AnyFiber, number>();
    let next = 0;
    while (next < programs.length || running.size > 0) {
      if (next < programs.length && (running.size === 0 || running.size + 1 <= concurrency)) {
        running.set(yield* fork(programs[next]!, { name: names[next] }), next++);
        continue;
      }
      const [fiber, exit] = yield* FiberOps.first([...running.keys()]);
      if (!exit.ok) {
        yield* FiberOps.interrupt([...running.keys()]);
        return yield* endLike(exit);
      }
      values[running.get(fiber)!] = exit.value;
      running.delete(fiber);
    }
    return values;
  }) as never;

export class Timeout {
  readonly _tag = "Timeout";
  readonly ms: number;

  constructor(ms: number) {
    this.ms = ms;
  }
}

const timeout = <A, S extends Row>(
  ms: number,
  program: Kyoot<A, S>,
  { name }: { readonly name?: string } = {},
): Kyoot<A, Fibers | OpsOf<typeof Clock.sleep> | S | FailRow<Timeout>> =>
  race([program, Clock.sleep(ms).flatMap(() => Fail.fail(new Timeout(ms)))], {
    names: name === undefined ? [] : [name, `${name}.timer`],
  });

export const Fiber = {
  fork,
  join,
  wait,
  interrupt: (...fibers: ReadonlyArray<AnyFiber>) => FiberOps.interrupt(fibers),
  yieldNow: () => FiberOps.yieldNow(),
  all,
  race,
  timeout,
};
