import { effect, gen, service } from "../core.ts";
import type { Kyoot } from "../model.ts";
import type { MergeAll, Op, Row } from "../types.ts";

const clock = service("clock", {
  sleep: effect<number, void>(),
  now: effect<void, number>(),
});

export type ClockRow = { "clock/sleep": Op<number, void>; "clock/now": Op<void, number> };

type ClockKey = keyof ClockRow;

type Handled<A, S extends Row, R extends Row = {}> = Kyoot<A, MergeAll<Omit<S, ClockKey> | R>>;

export const sleep = clock.sleep;

export const now = clock.now();

export const intercept = clock.intercept;

export const virtual = <A, S extends Row & Partial<ClockRow>>(
  k: Kyoot<A, S>,
): Handled<readonly [A, number], S> =>
  gen(function* () {
    let elapsed = 0;
    const a = yield* k.pipe(
      clock.handle({
        sleep: (ms) => {
          elapsed += ms;
        },
        now: () => elapsed,
      }),
    );
    return [a, elapsed] as const;
  }) as never;
