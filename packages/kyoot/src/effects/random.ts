import { answering, effect, perRun } from "../core.ts";

const random = effect<void, number>()("random");

export const next = random();

export const handle = random.handle;

export const intercept = random.intercept;

export const int = (max: number) => next.map((x) => Math.floor(x * max));

export const live = answering("random", (_: void) => Math.random());

const step = (seed: number) => {
  let t = (seed + 0x6d2b79f5) | 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return [((t ^ (t >>> 14)) >>> 0) / 4294967296, seed + 0x6d2b79f5] as const;
};

export const seeded = (seed: number) =>
  perRun(() => {
    let s = seed;
    return random.handle(() => {
      const [x, s2] = step(s);
      s = s2;
      return x;
    });
  });
