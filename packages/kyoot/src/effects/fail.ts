import { catchDefect, isKyoot, makeHandler, makeIntercept, op, succeed } from "../core.ts";
import type { AnyKyoot, Kyoot } from "../model.ts";
import type { MergeAll, Op, Payload, Row } from "../types.ts";
import { Result } from "./result.ts";

export { Result } from "./result.ts";
export type { Cause, DefectCause, Err, FailCause, Ok } from "./result.ts";

export type FailRow<E> = [E] extends [never] ? {} : { fail: Op<E, never> };

export const fail = <E>(e: E) => op<never>()("fail", e);

export const intercept = <E = unknown>() => makeIntercept<"fail", E, never>("fail");

type FailHandled<A, S extends Row, B, S2 extends Row> = Kyoot<
  A | B,
  MergeAll<Omit<S, "fail"> | S2>
>;

const handleFail = <A, S extends Row, B, S2 extends Row>(
  k: Kyoot<A, S>,
  onFail: (e: any) => Kyoot<B, S2>,
) => makeHandler("fail", k, onFail) as FailHandled<A, S, B, S2>;

export const run = <A, S extends Row & { fail?: Op<unknown, never> }>(k: Kyoot<A, S>) =>
  catchDefect(
    handleFail(k.map(Result.ok), (e) => succeed(Result.fail(e))),
    (d) => succeed(Result.defect(d)),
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

type RecoveryValue<R> = R extends Kyoot<infer B, any> ? B : R;
type RecoveryRow<R> = R extends Kyoot<any, infer S> ? S : {};

const toKyoot = (r: unknown): AnyKyoot => (isKyoot(r) ? r : succeed(r));

export const catchAll =
  <E, R>(f: (e: E) => R) =>
  <A, S extends Row & { fail?: Op<E, never> }>(
    k: Kyoot<A, S>,
  ): Kyoot<A | RecoveryValue<R>, MergeAll<Omit<S, "fail"> | RecoveryRow<R>>> =>
    handleFail(k, (e: E) => toKyoot(f(e))) as never;

export const orThrow = <A, S extends Row & { fail?: Op<unknown, never> }>(k: Kyoot<A, S>) =>
  handleFail(k, (e): Kyoot<never> => {
    throw e;
  });

type Tagged = { readonly _tag: string };

type Refail<S extends Row, E> = Omit<S, "fail"> | FailRow<E>;

export const catchTag =
  <T extends string, E extends { _tag: T }, R>(tag: T, f: (e: E) => R) =>
  <A, S extends Row & { fail?: Op<Tagged, never> }>(
    k: Kyoot<A, S>,
  ): Kyoot<
    A | RecoveryValue<R>,
    MergeAll<Refail<S, Exclude<Payload<S, "fail">, { _tag: T }>> | RecoveryRow<R>>
  > =>
    catchAll((e: Tagged): AnyKyoot => (e._tag === tag ? toKyoot(f(e as E)) : fail(e)))(k) as never;

export const mapError = <E, E2>(f: (e: E) => E2) => catchAll((e: E) => fail(f(e)));
