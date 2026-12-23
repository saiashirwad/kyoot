/** Picks which of the runnable fibers gets a turn, given how many turns there have been. */
export type Chooser = (runnable: ReadonlyArray<number>, turn: number) => number;

/** Makes a chooser. The same seed makes one that chooses the same. */
export type Strategy = (seed: number) => Chooser;

/** Mulberry32. */
export const prng = (seed: number) => {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/** `count` different turns out of the first `steps`. */
const someTurns = (r: () => number, count: number, steps: number) => {
  const turns = new Set<number>();
  while (turns.size < Math.min(count, steps)) turns.add(Math.floor(r() * steps));
  return turns;
};

/** Any runnable fiber, every turn. */
export const random: Strategy = (seed) => {
  const r = prng(seed);
  return (runnable) => runnable[Math.floor(r() * runnable.length)]!;
};

/**
 * Runs the fiber with the highest priority, and drops that to the lowest at `depth - 1` of the first
 * `steps` turns. Finds bugs that take a few switches in the right places, which `random` rarely hits.
 */
export const pct =
  ({
    depth = 2,
    steps = 100,
  }: { readonly depth?: number; readonly steps?: number } = {}): Strategy =>
  (seed) => {
    const r = prng(seed ^ 0x9e3779b9);
    const drops = [...someTurns(r, depth - 1, steps)];
    const priority = new Map<number, number>();
    const highest = (runnable: ReadonlyArray<number>) =>
      runnable.reduce((a, b) => (priority.get(b)! > priority.get(a)! ? b : a));
    return (runnable, turn) => {
      for (const id of runnable) if (!priority.has(id)) priority.set(id, depth + r());
      const drop = drops.indexOf(turn);
      if (drop >= 0) priority.set(highest(runnable), drop);
      return highest(runnable);
    };
  };

/** Lets a fiber go on for as long as it can, except at a few of the first `steps` turns. */
export const bounded =
  ({
    preemptions = 2,
    steps = 100,
  }: { readonly preemptions?: number; readonly steps?: number } = {}): Strategy =>
  (seed) => {
    const r = prng(seed ^ 0x85ebca6b);
    const switches = someTurns(r, preemptions, steps);
    let last = -1;
    return (runnable, turn) => {
      const others = runnable.filter((id) => id !== last);
      const stays = runnable.includes(last) && !(switches.has(turn) && others.length > 0);
      if (!stays) last = others[Math.floor(r() * others.length)]!;
      return last;
    };
  };

/** Repeats a schedule. Where that no longer fits the program, the first runnable fiber goes. */
export const replay =
  (schedule: ReadonlyArray<number>): Strategy =>
  () =>
  (runnable, turn) =>
    runnable.includes(schedule[turn]!) ? schedule[turn]! : runnable[0]!;
