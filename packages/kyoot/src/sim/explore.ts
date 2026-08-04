import type { FailureOf, Row } from "../core.ts";
import { showExit } from "./format.ts";
import { run, type RunOptions, type SimProgram, type SimResult } from "./scheduler.ts";
import type { Strategy } from "./strategy.ts";

export type Check<A, E> = (result: SimResult<A, E>) => boolean | string;

export interface Cost {
  readonly steps: number;
  readonly preemptions: number;
}

export interface Shrunk<A, E> {
  readonly result: SimResult<A, E>;

  readonly runs: number;
  readonly before: Cost;
  readonly after: Cost;
}

export type Explored<A, E> =
  | { readonly ok: true; readonly runs: number }
  | {
      readonly ok: false;
      readonly runs: number;
      readonly seed: number;
      readonly strategy: string;
      readonly reason: string;

      readonly result: SimResult<A, E>;

      readonly shrunk?: Shrunk<A, E>;
    };

export const showShrink = (s: Shrunk<unknown, unknown>) =>
  `shrunk in ${s.runs} runs: ${s.before.steps} -> ${s.after.steps} steps, ${s.before.preemptions} -> ${s.after.preemptions} preemptions`;

const verdictOf = <A, E>(check: Check<A, E> | undefined, r: SimResult<A, E>) =>
  check === undefined ? r.exit.ok || showExit(r.exit) : check(r);

type Pins = ReadonlyMap<string, number>;
const pinKey = (fiber: number, taken: number) => `${fiber}:${taken}`;

const guided = (pins: Pins, used: Map<string, number>): Strategy => ({
  name: "shrink",
  chooser: () => {
    let last = -1;
    const taken = new Map<number, number>();
    return (runnable) => {
      const stay = runnable.indexOf(last);
      const def = stay >= 0 ? stay : 0;
      const key = pinKey(last, taken.get(last) ?? 0);
      const want = pins.has(key) ? runnable.indexOf(pins.get(key)!) : -1;
      const i = want >= 0 ? want : def;
      if (i !== def) used.set(key, runnable[i]!);
      last = runnable[i]!;
      taken.set(last, (taken.get(last) ?? 0) + 1);
      return i;
    };
  },
});

type ShrinkOptions<A, S extends Row> = Omit<RunOptions, "seed" | "strategy"> & {
  readonly check?: Check<A, FailureOf<S>>;

  readonly maxRuns?: number;
};

export function shrink<A, S extends Row>(
  program: SimProgram<A, S>,
  failing: SimResult<A, FailureOf<S>>,
  options: ShrinkOptions<A, S> = {},
): Shrunk<A, FailureOf<S>> {
  const { maxRuns = 500, check } = options;
  const cost = (r: SimResult<A, FailureOf<S>>): Cost => ({
    steps: r.steps,
    preemptions: r.preemptions,
  });
  const before = cost(failing);
  let runs = 0;
  const tried = new Map<string, SimResult<A, FailureOf<S>> | undefined>();

  const attempt = (pins: Pins) => {
    const key = [...pins].join(";");
    if (tried.has(key) || runs >= maxRuns) return;
    runs++;
    const used = new Map<string, number>();
    const result = run(program, {
      ...options,
      seed: failing.seed,
      strategy: guided(pins, used),
      // Turns taken, not `steps`: a run that hit the limit counts the turn it was refused as well.
      maxSteps: Math.max(failing.schedule.length, 1),
    });
    const fails = verdictOf(check, result) !== true;
    tried.set(key, fails ? result : undefined);
    return fails ? { result, pins: used } : undefined;
  };

  const everything = new Map<string, number>();
  const taken = new Map<number, number>();
  let prev = -1;
  for (const id of failing.schedule) {
    everything.set(pinKey(prev, taken.get(prev) ?? 0), id);
    taken.set(id, (taken.get(id) ?? 0) + 1);
    prev = id;
  }
  const start = attempt(everything);
  if (start === undefined) return { result: failing, runs, before, after: before };

  let best = start.result;
  let pins = [...start.pins];
  const better = (r: SimResult<A, FailureOf<S>>) =>
    r.steps <= before.steps &&
    (r.preemptions < best.preemptions ||
      (r.preemptions === best.preemptions && r.steps <= best.steps));

  const take = (candidate: Array<[string, number]>) => {
    const hit = attempt(new Map(candidate));
    if (hit === undefined || !better(hit.result)) return false;
    best = hit.result;
    pins = [...hit.pins];
    return true;
  };

  const dropPins = () => {
    let n = 2;
    while (pins.length > 0 && runs < maxRuns) {
      const parts = Math.min(n, pins.length);
      const size = Math.ceil(pins.length / parts);
      let reduced = false;
      for (let at = 0; at < pins.length; at += size) {
        if (take([...pins.slice(0, at), ...pins.slice(at + size)])) {
          n = Math.max(parts - 1, 2);
          reduced = true;
          break;
        }
      }
      if (reduced) continue;
      if (parts >= pins.length) break;
      n = Math.min(pins.length, parts * 2);
    }
  };

  const mergePins = () => {
    for (let i = 0; i < pins.length; i++) {
      for (let j = i + 1; j < pins.length; j++) {
        const merged = pins.filter((_, k) => k !== j);
        merged[i] = [pins[i]![0], pins[j]![1]];

        if (take(merged) || take(merged.slice(i))) return true;
      }
    }
    return false;
  };

  do dropPins();
  while (runs < maxRuns && mergePins());

  for (let i = 0; i < pins.length; i++) {
    for (;;) {
      const [fiber, taken] = pins[i]![0].split(":").map(Number) as [number, number];
      if (taken <= 1 || runs >= maxRuns) break;
      const moved = [...pins];
      moved[i] = [pinKey(fiber, taken - 1), pins[i]![1]];
      const hit = attempt(new Map(moved));
      if (hit === undefined || !better(hit.result)) break;
      best = hit.result;
      pins = [...hit.pins];
    }
  }
  return { result: best, runs, before, after: cost(best) };
}

export function explore<A, S extends Row>(
  program: SimProgram<A, S>,
  options: Omit<RunOptions, "seed"> & {
    readonly seeds: number | Iterable<number>;
    readonly check?: Check<A, FailureOf<S>>;
    readonly shrink?: boolean;
  },
): Explored<A, FailureOf<S>> {
  const { seeds, check, shrink: doShrink = true } = options;
  const list = typeof seeds === "number" ? Array.from({ length: seeds }, (_, i) => i) : seeds;
  let runs = 0;
  for (const seed of list) {
    runs++;
    const result = run(program, { ...options, seed });
    const verdict = verdictOf(check, result);
    if (verdict !== true) {
      const reason = verdict === false ? `check failed: ${showExit(result.exit)}` : verdict;
      const found = { ok: false, runs, seed, strategy: result.strategy, reason, result } as const;
      if (!doShrink) return found;
      return { ...found, shrunk: shrink(program, result, options) };
    }
  }
  return { ok: true, runs };
}
