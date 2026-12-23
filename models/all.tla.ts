// Stateless checks of real functions over listed inputs.
import { Fiber } from "../src/index.ts";
import { run } from "../src/sim/scheduler.ts";
import { bounded, pct, random, replay } from "../src/sim/strategy.ts";

let concurrencyText!: "NaN" | "-1" | "0" | "0.5" | "1" | "2" | "3";
let count!: 0 | 1 | 2 | 3;
let seed!: 0 | 1;
let which!: "random" | "bounded" | "pct" | "replay";
export const keep = () => {
  seed = seed;
};

const strategies = {
  random,
  bounded: bounded({ steps: 10 }),
  pct: pct({ depth: 3, steps: 10 }),
  replay: replay([1, 9, 0]),
};
export const allGivesEveryValueInOrder = () => {
  const ps = [10, 20, 30].slice(0, count).map((v) => Fiber.yieldNow().map(() => v));
  const { exit } = run(Fiber.all(ps, { concurrency: Number(concurrencyText) }), {
    seed,
    strategy: strategies[which],
  });
  return exit.ok && (exit.value as number[]).join() === [10, 20, 30].slice(0, count).join();
};
