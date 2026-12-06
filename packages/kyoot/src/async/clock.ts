import { effect, gen, service } from "../core.ts";
import type { Kyoot } from "../model.ts";
import type { MergeAll, Op, Row } from "../types.ts";
import { fromPromise, type AsyncRow } from "./promise.ts";

const clock = service("clock", {
  sleep: effect<number, void>(),
  now: effect<void, number>(),
});

export { now, sleep } from "./effects.ts";

export type ClockRow = { "clock/sleep": Op<number, void>; "clock/now": Op<void, number> };

type ClockKey = keyof ClockRow;

type Handled<A, S extends Row, R extends Row = {}> = Kyoot<A, MergeAll<Omit<S, ClockKey> | R>>;

export const intercept = clock.intercept;

export const virtual = <A, S extends Row & Partial<ClockRow>>(
  k: Kyoot<A, S>,
): Handled<readonly [A, number], S> =>
  gen(function* () {
    let now = 0;
    const a = yield* k.pipe(
      clock.handle({
        sleep: (ms) => {
          now += ms;
        },
        now: () => now,
      }),
    );
    return [a, now] as const;
  }) as never;

export interface ManualClock {
  readonly now: number;
  readonly handler: <A, S extends Row & Partial<ClockRow>>(
    k: Kyoot<A, S>,
  ) => Handled<A, S, AsyncRow>;
  advance(ms: number): Promise<void>;
}

const flush = () =>
  new Promise<void>((r) =>
    typeof setImmediate === "function" ? setImmediate(r) : setTimeout(r, 0),
  );

export const manual = (): ManualClock => {
  let now = 0;
  const sleepers = new Set<{ readonly at: number; readonly wake: () => void }>();
  const sleepUntil = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      const s = { at: now + ms, wake: resolve };
      sleepers.add(s);
      signal.addEventListener("abort", () => sleepers.delete(s), { once: true });
    });
  const due = (target: number) =>
    [...sleepers].filter((s) => s.at <= target).sort((a, b) => a.at - b.at)[0];
  return {
    get now() {
      return now;
    },
    handler: (k) =>
      k.pipe(
        clock.handle({
          sleep: (ms) => fromPromise((signal) => sleepUntil(ms, signal)),
          now: () => now,
        }),
      ) as never,

    async advance(ms) {
      const target = now + ms;
      await flush();
      for (let s = due(target); s !== undefined; s = due(target)) {
        sleepers.delete(s);
        now = Math.max(now, s.at);
        s.wake();
        await flush();
      }
      now = target;
    },
  };
};
