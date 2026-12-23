import { Clock } from "./clock.ts";
import type { OpsOf } from "./effect.ts";
import {
  catchDefect,
  install,
  perform,
  succeed,
  toKyoot,
  type AnyKyoot,
  type BodyRow,
  type BodyValue,
  type Kyoot,
} from "./program.ts";
import {
  FAIL,
  type FailOp,
  type FailRow,
  type FailureOf,
  type Row,
  type WithoutFail,
} from "./row.ts";

export type Ok<A> = { readonly ok: true; readonly value: A };
export type Err<Cause> = { readonly ok: false; readonly cause: Cause };
export type Failure<E> = { readonly _tag: "Fail"; readonly error: E };
export type Defect = { readonly _tag: "Defect"; readonly defect: unknown };
export type Interrupted = { readonly _tag: "Interrupted" };

/** How a program ended: with a value, a failure it declares, a defect, or in one of the ways in X. */
export type Exit<A, E = never, X = never> = Ok<A> | Err<Failure<E> | Defect | X>;

export const Exit = {
  ok: <A>(value: A): Ok<A> => ({ ok: true, value }),
  fail: <E>(error: E): Err<Failure<E>> => ({ ok: false, cause: { _tag: "Fail", error } }),
  defect: (defect: unknown): Err<Defect> => ({ ok: false, cause: { _tag: "Defect", defect } }),
};

export const fail = <E>(error: E): Kyoot<never, FailOp<E>> => perform(FAIL, error) as never;

/** Ends `k` at its first failure. What comes after sees `k` with all of its cleanup done. */
const settle = (k: AnyKyoot): Kyoot<Ok<any> | Err<Failure<any>>, any> =>
  install({ [FAIL]: (error) => succeed(Exit.fail(error)) })(k.map(Exit.ok));

const recover =
  (f: (error: any) => unknown) =>
  (k: AnyKyoot): any =>
    settle(k).flatMap((exit) => (exit.ok ? succeed(exit.value) : toKyoot(f(exit.cause.error))));

/** Ends with an Exit instead of failing or throwing. */
export const run = <A, S extends Row>(
  k: Kyoot<A, S>,
): Kyoot<Exit<A, FailureOf<S>>, WithoutFail<S>> => settle(k).pipe(catchDefect(Exit.defect));

export const fromExit = <A, E>(exit: Exit<A, E>): Kyoot<A, FailRow<E>> => {
  if (exit.ok) return succeed(exit.value);
  if (exit.cause._tag === "Defect") throw exit.cause.defect;
  return fail(exit.cause.error) as never;
};

// In a `.pipe` the program is known, so the first overload of each of these gives the callback the
// error it will get. On its own a callback has to say what it takes, and `Takes` checks that later.

type ErrorOf<S extends Row> = Row extends S ? unknown : FailureOf<S>;
type Tagged<E, Tag> = Extract<E, { readonly _tag: Tag }>;

/** `unknown` if a callback that takes E can take every `Failure`, else an error that names the rest. */
type Takes<S extends Row, E, Failure = FailureOf<S>> = 0 extends 1 & S
  ? unknown
  : [Failure] extends [E]
    ? unknown
    : { readonly "failures the callback does not take": Exclude<Failure, E> };

type WithoutTag<S extends Row, Tag> =
  S extends FailOp<infer E> ? FailRow<Exclude<E, { readonly _tag: Tag }>> : S;

export function catchAll<S extends Row, R>(
  f: (error: ErrorOf<S>) => R,
): <A>(k: Kyoot<A, S>) => Kyoot<A | BodyValue<R>, WithoutFail<S> | BodyRow<R>>;
export function catchAll<E, R>(
  f: (error: E) => R,
): <A, S extends Row>(
  k: Kyoot<A, S> & Takes<S, E>,
) => Kyoot<A | BodyValue<R>, WithoutFail<S> | BodyRow<R>>;
export function catchAll(f: any): any {
  return recover(f);
}

export function catchTag<Tag extends string, S extends Row, R>(
  tag: Tag,
  f: (error: Tagged<ErrorOf<S>, Tag>) => R,
): <A>(k: Kyoot<A, S>) => Kyoot<A | BodyValue<R>, WithoutTag<S, Tag> | BodyRow<R>>;
export function catchTag<Tag extends string, E extends { readonly _tag: Tag }, R>(
  tag: Tag,
  f: (error: E) => R,
): <A, S extends Row>(
  k: Kyoot<A, S> & Takes<S, E, Tagged<FailureOf<S>, Tag>>,
) => Kyoot<A | BodyValue<R>, WithoutTag<S, Tag> | BodyRow<R>>;
export function catchTag(tag: string, f: any): any {
  return recover((error) => (error?._tag === tag ? f(error) : fail(error)));
}

export function mapError<S extends Row, E2>(
  f: (error: ErrorOf<S>) => E2,
): <A>(k: Kyoot<A, S>) => Kyoot<A, WithoutFail<S> | FailRow<E2>>;
export function mapError<E, E2>(
  f: (error: E) => E2,
): <A, S extends Row>(k: Kyoot<A, S> & Takes<S, E>) => Kyoot<A, WithoutFail<S> | FailRow<E2>>;
export function mapError(f: any): any {
  return recover((error) => fail(f(error)));
}

/** Throws failures, which makes them defects. */
export const orThrow = <A, S extends Row>(k: Kyoot<A, S>): Kyoot<A, WithoutFail<S>> =>
  recover((error) => {
    throw error;
  })(k);

export interface RetryPolicy {
  readonly times: number;
  readonly delay?: number | ((attempt: number) => number);
  readonly while?: (error: unknown) => boolean;
}

/** Runs the program again each time it fails. */
export const retry =
  ({ times, delay = 0, while: again = () => true }: RetryPolicy) =>
  <A, S extends Row>(k: Kyoot<A, S>): Kyoot<A, S | OpsOf<typeof Clock.sleep>> => {
    const attempt = (n: number): AnyKyoot =>
      recover((error) =>
        n < times && again(error)
          ? Clock.sleep(typeof delay === "function" ? delay(n) : delay).flatMap(() =>
              attempt(n + 1),
            )
          : fail(error),
      )(k);
    return attempt(0);
  };
