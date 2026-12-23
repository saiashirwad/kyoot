import type { FailureOf, Row } from "../row.ts";
import { problemWith, shrink, type Explored, type Options } from "./explore.ts";
import { run, type SimProgram } from "./scheduler.ts";
import type { Strategy } from "./strategy.ts";

export type Exhausted<A, E> =
  | {
      readonly ok: true;
      readonly runs: number;
      readonly complete: boolean;
    }
  | Extract<Explored<A, E>, { readonly ok: false }>;

/**
 * Runs a program in every schedule there is, until one fails. That is a proof where `explore` takes
 * samples, but only for a small program: every fiber and every op multiplies the schedules. What is
 * random is the same in all of them, and depends on the `seed`.
 */
export function exhaust<A, S extends Row>(
  program: SimProgram<A, S>,
  {
    maxRuns = 100_000,
    seed = 0,
    shrink: simplify = true,
    ...options
  }: Options<A, S> & {
    readonly maxRuns?: number;
    readonly seed?: number;
    readonly shrink?: boolean;
  } = {},
): Exhausted<A, FailureOf<S>> {
  let start: ReadonlyArray<number> = [];
  for (let runs = 1; ; runs++) {
    const lines: Array<ReadonlyArray<number>> = [];
    const strategy: Strategy = () => (runnable, turn) => {
      lines.push(runnable);
      return start[turn] ?? runnable[0]!;
    };
    const found = run(program, { ...options, seed, strategy });
    const reason = problemWith(found, options.check);
    if (reason !== undefined) {
      const result = simplify ? shrink(program, found, options) : found;
      return { ok: false, runs, reason, found, result };
    }

    const { schedule } = found;
    const nextInLine = (turn: number) => lines[turn]![lines[turn]!.indexOf(schedule[turn]!) + 1];
    let turn = schedule.length - 1;
    while (turn >= 0 && nextInLine(turn) === undefined) turn--;
    if (turn < 0) return { ok: true, runs, complete: true };
    if (runs >= maxRuns) return { ok: true, runs, complete: false };
    start = [...schedule.slice(0, turn), nextInLine(turn)!];
  }
}
