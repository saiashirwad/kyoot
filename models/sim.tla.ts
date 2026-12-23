// The simulator itself, whose verdicts everything else relies on: a run can be repeated exactly, time
// never goes back, and what `shrink` returns is the failure that was found, with no more switches.
import { Clock, Fail, Fiber, Kyoot } from "../src/index.ts";
import { shrink } from "../src/sim/explore.ts";
import { run } from "../src/sim/scheduler.ts";
import { bounded, pct, random, replay } from "../src/sim/strategy.ts";

let program!:
  | "spins, then fails"
  | "spins, first in line"
  | "lost update"
  | "sleeps"
  | "never wakes";
let which!: "random" | "pct" | "bounded";
let seed!: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;
export const keep = () => {
  seed = (seed + 0) as typeof seed;
};

const strategies = {
  random,
  pct: pct({ depth: 3, steps: 12 }),
  bounded: bounded({ preemptions: 2, steps: 12 }),
};

const build = (): Kyoot<unknown, any> =>
  Kyoot.gen(function* () {
    let flag = false;
    let count = 0;
    const sets = Kyoot.gen(function* () {
      for (let i = 0; i < 2; i++) yield* Fiber.yieldNow();
      flag = true;
    });
    const spins = Kyoot.gen(function* () {
      while (!flag) yield* Fiber.yieldNow();
      return yield* Fail.fail("found it");
    });
    const adds = Kyoot.gen(function* () {
      const before = count;
      yield* Fiber.yieldNow();
      count = before + 1;
    });
    switch (program) {
      case "spins, then fails":
        return yield* Fiber.all([sets, spins]) as any;
      case "spins, first in line":
        return yield* Fiber.all([spins, sets]) as any;
      case "lost update":
        yield* Fiber.all([adds, adds]);
        return count === 2 ? count : yield* Fail.fail("lost one") as any;
      case "sleeps":
        return yield* Fiber.all([Clock.sleep(2), Clock.sleep(1), Clock.now()]);
      case "never wakes":
        return yield* Clock.sleep(Infinity);
    }
  });

const tagOf = (exit: any): string => (exit.ok ? "ok" : exit.cause._tag);

const verdict = (): string => {
  const found = run(build() as any, { seed, maxSteps: 60, strategy: strategies[which] });
  const again = run(build() as any, { seed, maxSteps: 60, strategy: replay(found.schedule) });
  if (JSON.stringify(again) !== JSON.stringify(found)) return "a replay went differently";
  if (found.trace.some((e, i) => i > 0 && e.time < found.trace[i - 1]!.time))
    return "time went back";
  if (!Number.isFinite(found.now)) return "time ran out";
  if (which === "bounded" && found.preemptions > 2) return "too many switches";
  if (program === "never wakes" && tagOf(found.exit) !== "Deadlock") return "not a deadlock";
  if (found.exit.ok) return "fine";
  const least = shrink(build() as any, found);
  if (tagOf(least.exit) !== tagOf(found.exit)) return "shrank to another failure";
  return least.preemptions <= found.preemptions ? "fine" : "shrank to more switches";
};
export const theSimulatorCanBeTrusted = () => verdict() === "fine";
