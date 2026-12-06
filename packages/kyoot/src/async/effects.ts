import { gen, makeOp, succeed } from "../core.ts";
import * as Fail from "../effects/fail.ts";
import type { Err, FailRow, Result } from "../effects/fail.ts";
import type { AnyKyoot, Kyoot } from "../model.ts";
import type { Answer, MergeAll, Op, Payload, Row } from "../types.ts";

export interface Fiber<A, E = never> {
  readonly id: number;
  readonly name: string;
  readonly _A?: A;
  readonly _E?: E;
}

export type Interrupted = { readonly _tag: "Interrupted" };

export type Exit<E, A> = Result<E, A> | Err<Interrupted>;

export interface ForkRequest {
  readonly program: Kyoot<unknown, any>;
  readonly name: string | undefined;
}

export type ConcurrencyRow = {
  "fiber/fork": Op<ForkRequest, Fiber<unknown, unknown>>;
  "fiber/join": Op<Fiber<unknown, unknown>, Exit<unknown, unknown>>;

  "fiber/interrupt": Op<Fiber<unknown, unknown> | undefined, void>;
  "fiber/yield": Op<void, void>;
  "clock/sleep": Op<number, void>;
  "clock/now": Op<void, number>;
};

export type ConcurrencyKey = keyof ConcurrencyRow;

type Ops<K extends ConcurrencyKey> = Pick<ConcurrencyRow, K>;

export type Bubbled<S> = S extends unknown ? Omit<S, "fail"> : never;

export type FailOf<S> = Payload<S, "fail">;

const perform = <K extends ConcurrencyKey>(key: K, payload: Payload<ConcurrencyRow, K>) =>
  makeOp(key, payload) as Kyoot<Answer<ConcurrencyRow, K>, Ops<K>>;

export function fork<A, S extends Row>(
  program: Kyoot<A, S>,
  options: { readonly name?: string } = {},
): Kyoot<Fiber<A, FailOf<S>>, MergeAll<Ops<"fiber/fork"> | Bubbled<S>>> {
  return perform("fiber/fork", { program, name: options.name }) as never;
}

export const wait = <A, E>(fiber: Fiber<A, E>) =>
  perform("fiber/join", fiber) as Kyoot<Exit<E, A>, Ops<"fiber/join">>;

export const interrupt = (fiber: Fiber<unknown, unknown>) => perform("fiber/interrupt", fiber);

const interruptSelf = perform("fiber/interrupt", undefined) as Kyoot<never, Ops<"fiber/interrupt">>;

export const fromExit = <E, A>(
  exit: Exit<E, A>,
): Kyoot<A, MergeAll<FailRow<E> | Ops<"fiber/interrupt">>> => {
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

export const join = <A, E>(
  fiber: Fiber<A, E>,
): Kyoot<A, MergeAll<Ops<"fiber/join" | "fiber/interrupt"> | FailRow<E>>> =>
  wait(fiber).flatMap(fromExit) as never;

export const yieldNow = perform("fiber/yield", undefined);

export const sleep = (ms: number) => perform("clock/sleep", ms);

export const now = perform("clock/now", undefined);

export class Timeout {
  readonly _tag = "Timeout";
  readonly ms: number;
  constructor(ms: number) {
    this.ms = ms;
  }
}

type Spawning = Ops<"fiber/fork" | "fiber/join" | "fiber/interrupt">;

type Outcome = Result<unknown, unknown>;

const caught = (k: AnyKyoot) => Fail.run(k) as Kyoot<Outcome, {}>;

const first = (
  programs: ReadonlyArray<AnyKyoot>,
  names: ReadonlyArray<string | undefined> | undefined,
) =>
  gen(function* () {
    let winner: Outcome | undefined;
    const fibers: Fiber<unknown, unknown>[] = [];
    const settle = (i: number) => (r: Outcome) =>
      gen(function* () {
        if (winner !== undefined) return;
        winner = r;
        for (const [j, f] of fibers.entries()) if (j !== i) yield* interrupt(f);
      });
    for (const [i, program] of programs.entries()) {
      if (winner !== undefined) break;
      const body = caught(program).flatMap(settle(i));
      fibers.push(yield* fork(body, { name: names?.[i] }));
    }
    if (winner !== undefined) for (const f of fibers) yield* interrupt(f);
    for (const f of fibers) yield* wait(f);
    if (winner === undefined) return yield* interruptSelf;
    return yield* Fail.fromResult(winner);
  });

type RaceOptions = { readonly names?: ReadonlyArray<string> };

export function race<A, B, S1 extends Row, S2 extends Row>(
  a: Kyoot<A, S1>,
  b: Kyoot<B, S2>,
  options: RaceOptions = {},
): Kyoot<A | B, MergeAll<Spawning | Bubbled<S1> | Bubbled<S2> | FailRow<FailOf<S1> | FailOf<S2>>>> {
  return first([a, b], options.names) as never;
}

type AllOptions = { readonly concurrency?: number; readonly names?: ReadonlyArray<string> };

export function all<A, S extends Row = {}>(
  programs: ReadonlyArray<Kyoot<A, S>>,
  options: AllOptions = {},
): Kyoot<A[], MergeAll<Spawning | Bubbled<S> | FailRow<FailOf<S>>>> {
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
          for (const [j, f] of fibers.entries()) if (j !== w) yield* interrupt(f);
        }
      });
    for (let w = 0; w < workers && stopped === undefined; w++) {
      fibers.push(yield* fork(worker(w), { name: options.names?.[w] }));
    }
    if (stopped !== undefined) for (const f of fibers) yield* interrupt(f);
    let interrupted = false;
    for (const f of fibers) interrupted = !(yield* wait(f)).ok || interrupted;
    if (stopped !== undefined) return yield* Fail.fromResult(stopped);
    if (interrupted) return yield* interruptSelf;
    return values;
  }) as never;
}

type TimeoutOptions = { readonly name?: string };

export function timeout<A, S extends Row>(
  ms: number,
  program: Kyoot<A, S>,
  options: TimeoutOptions = {},
): Kyoot<A, MergeAll<Spawning | Ops<"clock/sleep"> | Bubbled<S> | FailRow<FailOf<S> | Timeout>>> {
  const timer = sleep(ms).flatMap(() => Fail.fail(new Timeout(ms)));
  const { name } = options;
  return first([program, timer], name === undefined ? undefined : [name, `${name}.timer`]) as never;
}
