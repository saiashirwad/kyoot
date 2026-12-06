import {
  collect as collecting,
  forEach as eaching,
  gen,
  makeIntercept,
  op,
  type Body,
} from "../core.ts";
import type { Kyoot } from "../model.ts";
import type { Op } from "../types.ts";

export const value = <E>(e: E) => op<void>()("emit", e);

export const intercept = <E = unknown, Ret extends Body<void> = Body<void>>(
  f: (payload: E, next: (payload: E) => Kyoot<void, { emit: Op<E, void> }>) => Ret,
) => makeIntercept<"emit", E, void>("emit")(f);

export const fromIterable = <E>(items: Iterable<E>) =>
  gen(function* () {
    for (const e of items) yield* value(e);
  });

export const collect = collecting("emit");

export const forEach = <E, R>(f: (e: E) => R) => eaching("emit", f);

export const map = <E, E2>(f: (e: E) => E2) => forEach((e: E) => value(f(e)));

export const discard = forEach(() => {});
