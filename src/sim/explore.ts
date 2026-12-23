import type { FailureOf, Row } from "../row.ts";
import { showExit } from "./format.ts";
import { run, type RunOptions, type SimProgram, type SimResult } from "./scheduler.ts";
import type { Strategy } from "./strategy.ts";

export type Check<A, E> = (result: SimResult<A, E>) => boolean | string;

export type Explored<A, E> =
  | { readonly ok: true; readonly runs: number }
  | {
      readonly ok: false;
      readonly runs: number;
      readonly reason: string;
      readonly found: SimResult<A, E>;
      readonly result: SimResult<A, E>;
    };

export type Options<A, S extends Row> = Omit<RunOptions, "seed" | "strategy"> & {
  readonly check?: Check<A, FailureOf<S>>;
};

export const problemWith = <A, E>(
  result: SimResult<A, E>,
  check: Check<A, E> = ({ exit }) => exit.ok || showExit(exit),
): string | undefined => {
  const verdict = check(result);
  if (verdict === true) return undefined;
  return verdict === false ? `check failed: ${showExit(result.exit)}` : verdict;
};

export function explore<A, S extends Row>(
  program: SimProgram<A, S>,
  options: Options<A, S> & {
    readonly seeds: number;
    readonly strategy?: Strategy;
    readonly shrink?: boolean;
  },
): Explored<A, FailureOf<S>> {
  for (let seed = 0; seed < options.seeds; seed++) {
    const found = run(program, { ...options, seed });
    const reason = problemWith(found, options.check);
    if (reason === undefined) continue;
    const result = options.shrink === false ? found : shrink(program, found, options);
    return { ok: false, runs: seed + 1, reason, found, result };
  }
  return { ok: true, runs: options.seeds };
}

/**
 * A part of a schedule in which one fiber has all the turns, until it has had `turns` in all. As that
 * counts from the start, it ends at the same point when an earlier stretch of the fiber is left out.
 */
interface Stretch {
  readonly fiber: number;
  readonly turns: number;
}

const stretchesOf = (schedule: ReadonlyArray<number>): ReadonlyArray<Stretch> => {
  const turns = new Map<number, number>();
  return schedule.flatMap((fiber, i) => {
    turns.set(fiber, (turns.get(fiber) ?? 0) + 1);
    return schedule[i + 1] === fiber ? [] : { fiber, turns: turns.get(fiber)! };
  });
};

const following =
  (stretches: ReadonlyArray<Stretch>): Strategy =>
  () => {
    const turns = new Map<number, number>();
    let next = 0;
    let last = -1;
    return (runnable) => {
      const over = ({ fiber, turns: end }: Stretch) =>
        !runnable.includes(fiber) || (turns.get(fiber) ?? 0) >= end;
      while (next < stretches.length && over(stretches[next]!)) next++;
      if (next < stretches.length) last = stretches[next]!.fiber;
      else if (!runnable.includes(last)) last = runnable[0]!;
      turns.set(last, (turns.get(last) ?? 0) + 1);
      return last;
    };
  };

const hitLimit = ({ exit }: SimResult<unknown, unknown>) =>
  !exit.ok && exit.cause._tag === "StepLimit";

export function shrink<A, S extends Row>(
  program: SimProgram<A, S>,
  failing: SimResult<A, FailureOf<S>>,
  options: Options<A, S> = {},
): SimResult<A, FailureOf<S>> {
  let simplest = failing;
  let stretches = stretchesOf(failing.schedule);

  const accept = (simpler: ReadonlyArray<Stretch>) => {
    const result = run(program, {
      ...options,
      seed: failing.seed,
      strategy: following(simpler),
      maxSteps: failing.schedule.length,
    });
    if (result.preemptions > simplest.preemptions) return false;
    // Never getting to the end is another problem than failing there. It may also just be cut short here.
    if (hitLimit(result) !== hitLimit(failing)) return false;
    if (problemWith(result, options.check) === undefined) return false;
    simplest = result;
    stretches = simpler;
    return true;
  };

  for (const id of new Set(failing.schedule)) {
    accept(stretches.map((s) => (s.fiber === id ? { ...s, turns: Infinity } : s)));
  }
  for (let size = stretches.length; size >= 1; size = Math.floor(size / 2)) {
    for (let at = 0; at < stretches.length;) {
      if (!accept([...stretches.slice(0, at), ...stretches.slice(at + size)])) at += size;
    }
  }
  return simplest.preemptions < failing.preemptions ? shrink(program, simplest, options) : simplest;
}
