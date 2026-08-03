import {
  catchDefect,
  FAIL_ID,
  FAIL_KEY,
  makeHandler,
  makeIntercept,
  makeOp,
  succeed,
  type AnyKyoot,
  type Kyoot,
  type OnOp,
  type Op,
  type OpId,
  type PayloadOf,
  type Row,
} from "./core.ts";
import { sleep, type SleepOp } from "./clock.ts";

export type FailCause<E> = { readonly _tag: "Fail"; readonly error: E };
export type DefectCause = { readonly _tag: "Defect"; readonly defect: unknown };
export type Interrupted = { readonly _tag: "Interrupted" };
export type Cause<E, X = never> = FailCause<E> | DefectCause | X;

export type Ok<A> = { readonly ok: true; readonly value: A };
export type Err<C> = { readonly ok: false; readonly cause: C };
export type Exit<E, A, X = never> = Ok<A> | Err<Cause<E, X>>;
export type Result<E, A> = Exit<E, A>;

export const Result = {
  ok<A>(value: A): Ok<A> {
    return { ok: true, value };
  },
  fail<E>(error: E): Err<FailCause<E>> {
    return { ok: false, cause: { _tag: "Fail", error } };
  },
  defect(defect: unknown): Err<DefectCause> {
    return { ok: false, cause: { _tag: "Defect", defect } };
  },
};

export type FailOp<E> = Op<OpId<typeof FAIL_ID, typeof FAIL_KEY>, E, never>;
export type FailRow<E> = [E] extends [never] ? never : FailOp<E>;

export type FailPayload<S extends Row> = PayloadOf<
  Extract<S, { readonly _id: { readonly _id: typeof FAIL_ID } }>
>;

export type WithoutFail<S extends Row> = Exclude<
  S,
  { readonly _id: { readonly _id: typeof FAIL_ID } }
>;

export const fail = <E>(e: E): Kyoot<never, FailOp<E>> => makeOp(FAIL_ID, e) as never;

export const intercept = <E = unknown, S2 extends Row = never>(
  f: (payload: E, next: (payload: E) => Kyoot<never, FailOp<E>>) => Kyoot<never, S2>,
) =>
  makeIntercept<OpId<typeof FAIL_ID, typeof FAIL_KEY>, E, never>(FAIL_ID, {
    local: true,
    atomic: true,
  })(f);

const handleFail = <A, S extends Row, B, S2 extends Row>(
  k: Kyoot<A, S>,
  onFail: (e: any) => Kyoot<B, S2>,
): Kyoot<A | B, WithoutFail<S> | S2> => {
  const onOp: OnOp = (e: any) => onFail(e);
  onOp.local = true;
  onOp.atomic = true;
  return makeHandler(FAIL_ID, k, onOp) as Kyoot<A | B, WithoutFail<S> | S2>;
};

export const run = <A, S extends Row>(
  k: Kyoot<A, S>,
): Kyoot<Exit<FailPayload<S>, A>, WithoutFail<S>> =>
  handleFail(k.map(Result.ok), (e) => succeed(Result.fail(e))).pipe(
    catchDefect((d) => succeed(Result.defect(d))),
  ) as never;

export const fromResult = <E, A = never>(r: Result<E, A>): Kyoot<A, FailRow<E>> => {
  if (r.ok) return succeed(r.value);
  switch (r.cause._tag) {
    case "Fail":
      return fail(r.cause.error) as unknown as Kyoot<A, FailRow<E>>;
    case "Defect":
      throw r.cause.defect;
  }
};

export const catchAll =
  <E, B, S2 extends Row>(f: (e: E) => Kyoot<B, S2>) =>
  <A, S extends Row>(k: Kyoot<A, S>): Kyoot<A | B, WithoutFail<S> | S2> =>
    handleFail(k, f) as never;

export const orThrow = <A, S extends Row>(k: Kyoot<A, S>): Kyoot<A, WithoutFail<S>> =>
  handleFail(k, (e): Kyoot<never, never> => {
    throw e;
  }) as never;

type Tagged = { readonly _tag: string };

type WithoutFailTag<S extends Row, T extends string> = S extends unknown
  ? S extends { readonly _id: { readonly _id: typeof FAIL_ID } }
    ? PayloadOf<S> extends { readonly _tag: T }
      ? never
      : [Exclude<PayloadOf<S>, { readonly _tag: T }>] extends [never]
        ? never
        : [Exclude<PayloadOf<S>, { readonly _tag: T }>] extends [PayloadOf<S>]
          ? S
          : FailOp<Exclude<PayloadOf<S>, { readonly _tag: T }>>
    : S
  : never;

export const catchTag =
  <T extends string, E extends { _tag: T }, B, S2 extends Row>(tag: T, f: (e: E) => Kyoot<B, S2>) =>
  <A, S extends Row>(k: Kyoot<A, S>): Kyoot<A | B, WithoutFailTag<S, T> | S2> =>
    catchAll((e: Tagged): AnyKyoot => (e._tag === tag ? f(e as E) : fail(e)))(k) as never;

export const mapError = <E, E2>(f: (e: E) => E2) => catchAll((e: E) => fail(f(e)));

export interface RetryPolicy {
  readonly times: number;
  readonly delay?: number | ((attempt: number) => number);
  readonly while?: (error: unknown) => boolean;
}

export const retry =
  (policy: RetryPolicy) =>
  <A, S extends Row>(k: Kyoot<A, S>): Kyoot<A, S | SleepOp> => {
    const attempt = (tries: number): Kyoot<A, any> =>
      k.pipe(
        catchAll((e: unknown): Kyoot<A, any> => {
          if (tries >= policy.times || policy.while?.(e) === false) return fail(e);
          const { delay = 0 } = policy;
          return sleep(typeof delay === "function" ? delay(tries) : delay).flatMap(() =>
            attempt(tries + 1),
          );
        }),
      );
    return attempt(0);
  };
