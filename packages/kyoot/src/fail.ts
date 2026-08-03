import { catchDefect, makeHandler, makeIntercept, op, succeed } from "./core.ts";
import { sleep } from "./clock.ts";
import { FAIL_KEY } from "./model.ts";
import type { AnyKyoot, Kyoot, OnOp } from "./model.ts";
import type { MergeAll, Op, Payload, Row } from "./types.ts";
import { Result } from "./result.ts";

export { Result } from "./result.ts";
export type { Cause, DefectCause, Err, FailCause, Ok } from "./result.ts";

export type FailRow<E> = [E] extends [never] ? {} : { fail: Op<E, never> };

export const fail = <E>(e: E) => op<never>()(FAIL_KEY, e);

export const intercept = <E = unknown, S2 extends Row = {}>(
  f: (payload: E, next: (payload: E) => Kyoot<never, { fail: Op<E, never> }>) => Kyoot<never, S2>,
) => makeIntercept<typeof FAIL_KEY, E, never>(FAIL_KEY, { local: true, atomic: true })(f);

type FailHandled<A, S extends Row, B, S2 extends Row> = Kyoot<
  A | B,
  MergeAll<Omit<S, "fail"> | S2>
>;

const handleFail = <A, S extends Row, B, S2 extends Row>(
  k: Kyoot<A, S>,
  onFail: (e: any) => Kyoot<B, S2>,
): FailHandled<A, S, B, S2> => {
  const onOp: OnOp = (e: any) => onFail(e);
  onOp.local = true;
  onOp.atomic = true;
  return makeHandler(FAIL_KEY, k, onOp) as FailHandled<A, S, B, S2>;
};

export const run = <A, S extends Row & { fail?: Op<unknown, never> }>(k: Kyoot<A, S>) =>
  handleFail(k.map(Result.ok), (e) => succeed(Result.fail(e))).pipe(
    catchDefect((d) => succeed(Result.defect(d))),
  );

export const fromResult = <E, A = never>(r: Result<E, A>): Kyoot<A, FailRow<E>> => {
  if (r.ok) return succeed(r.value);
  switch (r.cause._tag) {
    case "Fail":
      return fail(r.cause.error) as Kyoot<A, FailRow<E>>;
    case "Defect":
      throw r.cause.defect;
  }
};

export const catchAll =
  <E, B, S2 extends Row>(f: (e: E) => Kyoot<B, S2>) =>
  <A, S extends Row & { fail?: Op<E, never> }>(
    k: Kyoot<A, S>,
  ): Kyoot<A | B, MergeAll<Omit<S, "fail"> | S2>> =>
    handleFail(k, f) as never;

export const orThrow = <A, S extends Row & { fail?: Op<unknown, never> }>(k: Kyoot<A, S>) =>
  handleFail(k, (e): Kyoot<never> => {
    throw e;
  });

type Tagged = { readonly _tag: string };

type Refail<S extends Row, E> = Omit<S, "fail"> | FailRow<E>;

export const catchTag =
  <T extends string, E extends { _tag: T }, B, S2 extends Row>(tag: T, f: (e: E) => Kyoot<B, S2>) =>
  <A, S extends Row & { fail?: Op<Tagged, never> }>(
    k: Kyoot<A, S>,
  ): Kyoot<A | B, MergeAll<Refail<S, Exclude<Payload<S, "fail">, { _tag: T }>> | S2>> => {
    return catchAll((e: Tagged): AnyKyoot => (e._tag === tag ? f(e as E) : fail(e)))(k) as never;
  };

export const mapError = <E, E2>(f: (e: E) => E2) => catchAll((e: E) => fail(f(e)));

export interface RetryPolicy {
  readonly times: number;
  readonly delay?: number | ((attempt: number) => number);
  readonly while?: (error: unknown) => boolean;
}

const delayOf = ({ delay = 0 }: RetryPolicy, attempt: number) =>
  typeof delay === "function" ? delay(attempt) : delay;

export const retry =
  (policy: RetryPolicy) =>
  <A, S extends Row & { fail?: Op<unknown, never> }>(
    k: Kyoot<A, S>,
  ): Kyoot<A, MergeAll<S | { "clock/sleep": Op<number, void> }>> => {
    const attempt = (tries: number): Kyoot<A, any> =>
      k.pipe(
        catchAll((e: unknown): Kyoot<A, any> =>
          tries >= policy.times || policy.while?.(e) === false
            ? fail(e)
            : sleep(delayOf(policy, tries)).flatMap(() => attempt(tries + 1)),
        ),
      );
    return attempt(0);
  };
