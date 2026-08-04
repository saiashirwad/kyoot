import { Clock } from "./clock.ts";
import {
  defer,
  effect,
  gen,
  op,
  succeed,
  type AnyKyoot,
  type FailRow,
  type FailureOf,
  type Kyoot,
  type OpsOf,
  type Row,
  type RowOf,
  type ValueOf,
  type WithoutFail,
} from "./core.ts";
import * as Fail from "./fail.ts";
import type { Exit, Interrupted } from "./fail.ts";

/** A program that runs next to the one that forked it, and ends with an A or fails with an E. */
export interface Fiber<out A, out E = never> {
  readonly id: number;
  readonly name: string;
  readonly _ends?: readonly [A, E];
}

type AnyFiber = Fiber<unknown, unknown>;

/** What a driver needs to answer to have fibers. The typed ways to perform these are in `Fiber`. */
export const FiberOps = effect("fiber", {
  fork: op<{ readonly program: AnyKyoot; readonly name: string | undefined }, AnyFiber>(),
  /** Waits for a fiber to end. */
  join: op<AnyFiber, Exit<unknown, unknown, Interrupted>>(),
  /** Stops a fiber, and waits until its cleanup is done. */
  interrupt: op<AnyFiber>(),
  /** Ends the fiber that performs it, as interrupted. */
  stop: op<void, never>(),
  yieldNow: op(),
});

type Forks = OpsOf<typeof FiberOps.fork>;
type Joins = OpsOf<typeof FiberOps.join>;
type Stops = OpsOf<typeof FiberOps.stop>;
/** What it takes to run several programs and stop the ones that are left. */
type Races = Forks | Joins | Stops | OpsOf<typeof FiberOps.interrupt>;

/**
 * Starts a fiber. Its effects are handled by the handlers around the fork, and its failure goes to
 * whoever joins it. It is interrupted if it is still running when the fiber that forked it ends.
 */
const fork = <A, S extends Row>(
  program: Kyoot<A, S>,
  options: { readonly name?: string } = {},
): Kyoot<Fiber<A, FailureOf<S>>, Forks | WithoutFail<S>> =>
  FiberOps.fork({ program, name: options.name }) as never;

/** Waits for a fiber, and tells how it ended. */
const wait = <A, E>(fiber: Fiber<A, E>): Kyoot<Exit<A, E, Interrupted>, Joins> =>
  FiberOps.join(fiber) as never;

/** Waits for a fiber, and ends the same way: with its value, its failure, its defect, or stopped. */
const join = <A, E>(fiber: Fiber<A, E>): Kyoot<A, Joins | Stops | FailRow<E>> =>
  gen(function* () {
    const exit = yield* wait(fiber);
    if (!exit.ok && exit.cause._tag === "Interrupted") return yield* FiberOps.stop();
    return yield* Fail.fromExit(exit as Exit<A, E>);
  });

type Decide = (exit: Exit<unknown, unknown>) => AnyKyoot;

/**
 * Runs every body in a fiber of its own, until one of them decides how this ends. Then it stops the
 * others, and waits for all of them. If nobody decides, `otherwise` does.
 */
const untilDecided = (
  bodies: ReadonlyArray<(decide: Decide) => AnyKyoot>,
  names: ReadonlyArray<string | undefined>,
  otherwise: () => AnyKyoot,
): AnyKyoot =>
  gen(function* () {
    const fibers: AnyFiber[] = [];
    let outcome: Exit<unknown, unknown> | undefined;
    const stopOthers = (self?: number) =>
      gen(function* () {
        for (const [i, fiber] of fibers.entries()) if (i !== self) yield* FiberOps.interrupt(fiber);
      });

    for (const [i, body] of bodies.entries()) {
      if (outcome !== undefined) break;
      const decide: Decide = (exit) =>
        gen(function* () {
          if (outcome !== undefined) return;
          outcome = exit;
          yield* stopOthers(i);
        });
      fibers.push(yield* fork(body(decide), { name: names[i] }));
    }
    if (outcome !== undefined) yield* stopOthers();

    let stopped = false;
    for (const fiber of fibers) if (!(yield* wait(fiber)).ok) stopped = true;
    if (outcome !== undefined) return yield* Fail.fromExit(outcome) as AnyKyoot;
    return yield* stopped ? (FiberOps.stop() as AnyKyoot) : otherwise();
  });

/** Runs programs at the same time, and ends the way the first of them ends. The others are stopped. */
const race = <const Ks extends ReadonlyArray<AnyKyoot>>(
  programs: Ks,
  options: { readonly names?: ReadonlyArray<string> } = {},
): Kyoot<ValueOf<Ks[number]>, Races | RowOf<Ks[number]>> =>
  untilDecided(
    programs.map((program) => (decide) => Fail.run(program).flatMap(decide)),
    options.names ?? [],
    () => FiberOps.stop() as AnyKyoot,
  );

/**
 * Runs programs at the same time, or at most `concurrency` of them, and collects their values. If
 * one fails, the others are stopped.
 */
const all = <const Ks extends ReadonlyArray<AnyKyoot>>(
  programs: Ks,
  options: { readonly concurrency?: number; readonly names?: ReadonlyArray<string> } = {},
): Kyoot<{ -readonly [K in keyof Ks]: ValueOf<Ks[K]> }, Races | RowOf<Ks[number]>> =>
  defer(() => {
    const { concurrency = Infinity, names = [] } = options;
    const workers = Math.min(programs.length, Math.floor(concurrency) || 1);
    const values: unknown[] = new Array(programs.length);
    let next = workers;
    let failed = false;
    const worker = (first: number) => (decide: Decide) =>
      gen(function* () {
        for (let i = first; !failed && i < programs.length; i = next++) {
          const exit = yield* Fail.run(programs[i]!);
          if (!exit.ok) {
            failed = true;
            return yield* decide(exit);
          }
          values[i] = exit.value;
        }
      });
    return untilDecided(
      Array.from({ length: workers }, (_, w) => worker(w)),
      // A fiber that runs one program goes by its name. One that runs several can't.
      workers === programs.length
        ? names
        : Array.from({ length: workers }, (_, w) => `${names[0] ?? "all"}.w${w}`),
      () => succeed(values),
    );
  }) as never;

export class Timeout {
  readonly _tag = "Timeout";
  readonly ms: number;

  constructor(ms: number) {
    this.ms = ms;
  }
}

/** Fails with a Timeout, and stops the program, if it takes longer than `ms`. */
const timeout = <A, S extends Row>(
  ms: number,
  program: Kyoot<A, S>,
  { name }: { readonly name?: string } = {},
): Kyoot<A, Races | OpsOf<typeof Clock.sleep> | S | FailRow<Timeout>> =>
  race(
    [program, Clock.sleep(ms).flatMap(() => Fail.fail(new Timeout(ms)))],
    name === undefined ? {} : { names: [name, `${name}.timer`] },
  );

export const Fiber = {
  fork,
  join,
  wait,
  interrupt: (fiber: AnyFiber) => FiberOps.interrupt(fiber),
  /** Lets other fibers run first. */
  yieldNow: () => FiberOps.yieldNow(),
  all,
  race,
  timeout,
};
