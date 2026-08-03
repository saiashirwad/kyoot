import { sleep, type NowOp, type SleepOp } from "./clock.ts";
import {
  FAIL_ID,
  gen,
  makeOp,
  registerName,
  succeed,
  type AnyKyoot,
  type AnyOp,
  type Kyoot,
  type Op,
  type OpId,
  type Row,
} from "./core.ts";
import * as Fail from "./fail.ts";
import type { Exit, FailPayload, FailRow, Interrupted, Result } from "./fail.ts";

export type { Exit, Interrupted };

export interface Fiber<A, E = never> {
  readonly id: number;
  readonly name: string;
  readonly _A?: A;
  readonly _E?: E;
}

export interface ForkRequest {
  readonly program: Kyoot<unknown, any>;
  readonly name: string | undefined;
}

export const FORK_ID = Symbol("fiber/fork");
export const JOIN_ID = Symbol("fiber/join");
export const INTERRUPT_ID = Symbol("fiber/interrupt");
export const YIELD_ID = Symbol("fiber/yield");

for (const [token, name] of [
  [FORK_ID, "fiber/fork"],
  [JOIN_ID, "fiber/join"],
  [INTERRUPT_ID, "fiber/interrupt"],
  [YIELD_ID, "fiber/yield"],
] as const) {
  registerName(token, name);
}

export type ForkOp = Op<OpId<typeof FORK_ID, "fiber/fork">, ForkRequest, Fiber<unknown, unknown>>;
export type JoinOp = Op<
  OpId<typeof JOIN_ID, "fiber/join">,
  Fiber<unknown, unknown>,
  Exit<unknown, unknown, Interrupted>
>;
export type InterruptOp = Op<
  OpId<typeof INTERRUPT_ID, "fiber/interrupt">,
  Fiber<unknown, unknown> | undefined,
  void
>;
export type YieldOp = Op<OpId<typeof YIELD_ID, "fiber/yield">, void, void>;

export type ConcurrencyRow = ForkOp | JoinOp | InterruptOp | YieldOp | SleepOp | NowOp;

export type Spawning = ForkOp | JoinOp | InterruptOp;

/** Child's non-fail ops bubble to the forker; fail moves into Fiber<A, E>. */
export type Bubbled<S extends Row> = Exclude<S, { readonly _id: { readonly _id: typeof FAIL_ID } }>;

export type FailOf<S extends Row> = FailPayload<S>;

const perform = <A, O extends AnyOp>(token: PropertyKey, payload: unknown): Kyoot<A, O> =>
  makeOp(token, payload) as Kyoot<A, O>;

export function fork<A, S extends Row>(
  program: Kyoot<A, S>,
  options: { readonly name?: string } = {},
): Kyoot<Fiber<A, FailPayload<S>>, ForkOp | Bubbled<S>> {
  return perform<Fiber<A, FailPayload<S>>, ForkOp>(FORK_ID, {
    program,
    name: options.name,
  }) as never;
}

export const wait = <A, E>(fiber: Fiber<A, E>): Kyoot<Exit<E, A, Interrupted>, JoinOp> =>
  perform<Exit<E, A, Interrupted>, JoinOp>(JOIN_ID, fiber);

export const interrupt = (fiber: Fiber<unknown, unknown>) =>
  perform<void, InterruptOp>(INTERRUPT_ID, fiber);

const interruptSelf = perform<never, InterruptOp>(INTERRUPT_ID, undefined);

export const fromExit = <E, A>(
  exit: Exit<E, A, Interrupted>,
): Kyoot<A, FailRow<E> | InterruptOp> => {
  if (exit.ok) return succeed(exit.value);
  switch (exit.cause._tag) {
    case "Fail":
      return Fail.fail(exit.cause.error) as never;
    case "Defect":
      throw exit.cause.defect;
    case "Interrupted":
      return interruptSelf as never;
  }
};

export const join = <A, E>(fiber: Fiber<A, E>): Kyoot<A, JoinOp | InterruptOp | FailRow<E>> =>
  wait(fiber).flatMap(fromExit) as never;

export const yieldNow = perform<void, YieldOp>(YIELD_ID, undefined);

export class Timeout {
  readonly _tag = "Timeout";
  readonly ms: number;
  constructor(ms: number) {
    this.ms = ms;
  }
}

type Outcome = Result<unknown, unknown>;

const caught = (k: AnyKyoot) => Fail.run(k) as Kyoot<Outcome, never>;

const stopAll = (fibers: ReadonlyArray<Fiber<unknown, unknown>>, except?: number) =>
  gen(function* () {
    for (const [j, f] of fibers.entries()) if (j !== except) yield* interrupt(f);
  });

const awaitAll = (fibers: ReadonlyArray<Fiber<unknown, unknown>>) =>
  gen(function* () {
    const exits: Array<Exit<unknown, unknown, Interrupted>> = [];
    for (const f of fibers) exits.push(yield* wait(f));
    return exits;
  });

const first = (
  programs: ReadonlyArray<AnyKyoot>,
  names: ReadonlyArray<string | undefined> | undefined,
) =>
  gen(function* () {
    let winner: Outcome | undefined;
    const fibers: Fiber<unknown, unknown>[] = [];
    for (const [i, program] of programs.entries()) {
      if (winner !== undefined) break;
      const body = caught(program).flatMap((r) =>
        gen(function* () {
          if (winner !== undefined) return;
          winner = r;
          yield* stopAll(fibers, i);
        }),
      );
      fibers.push(yield* fork(body, { name: names?.[i] }));
    }
    if (winner !== undefined) yield* stopAll(fibers);
    yield* awaitAll(fibers);
    if (winner === undefined) return yield* interruptSelf;
    return yield* Fail.fromResult(winner);
  });

type RaceOptions = { readonly names?: ReadonlyArray<string> };

export function race<A, B, S1 extends Row, S2 extends Row>(
  a: Kyoot<A, S1>,
  b: Kyoot<B, S2>,
  options: RaceOptions = {},
): Kyoot<A | B, Spawning | Bubbled<S1> | Bubbled<S2> | FailRow<FailPayload<S1> | FailPayload<S2>>> {
  return first([a, b], options.names) as never;
}

type AllOptions = { readonly concurrency?: number; readonly names?: ReadonlyArray<string> };

export function all<A, S extends Row = never>(
  programs: ReadonlyArray<Kyoot<A, S>>,
  options: AllOptions = {},
): Kyoot<A[], Spawning | Bubbled<S> | FailRow<FailPayload<S>>> {
  return gen(function* () {
    const n = programs.length;
    if (n === 0) return [];
    const limit = options.concurrency ?? n;
    const workers = Math.min(n, Math.max(1, Number.isNaN(limit) ? n : Math.floor(limit)));
    const values: unknown[] = new Array(n);
    const fibers: Fiber<unknown, unknown>[] = [];
    let next = workers;
    let stopped: Outcome | undefined;

    const worker = (w: number) =>
      gen(function* () {
        for (let i = w; stopped === undefined && i < n; i = next++) {
          const r = yield* caught(programs[i]!);
          if (r.ok) {
            values[i] = r.value;
            continue;
          }
          if (stopped !== undefined) return;
          stopped = r;
          yield* stopAll(fibers, w);
        }
      });
    for (let w = 0; w < workers && stopped === undefined; w++) {
      fibers.push(
        yield* fork(worker(w), {
          name: workers < n ? `${options.names?.[0] ?? "all"}.w${w}` : options.names?.[w],
        }),
      );
    }
    if (stopped !== undefined) yield* stopAll(fibers);
    const exits = yield* awaitAll(fibers);
    if (stopped !== undefined) return yield* Fail.fromResult(stopped);
    if (exits.some((e) => !e.ok)) return yield* interruptSelf;
    return values;
  }) as never;
}

type TimeoutOptions = { readonly name?: string };

export function timeout<A, S extends Row>(
  ms: number,
  program: Kyoot<A, S>,
  options: TimeoutOptions = {},
): Kyoot<A, Spawning | SleepOp | Bubbled<S> | FailRow<FailPayload<S> | Timeout>> {
  const timer = sleep(ms).flatMap(() => Fail.fail(new Timeout(ms)));
  const { name } = options;
  return first([program, timer], name === undefined ? undefined : [name, `${name}.timer`]) as never;
}

export const Fiber = { fork, join, wait, interrupt, yieldNow, all, race, timeout };
