import type { Row } from "./types.ts";

const effectNames = new Map<PropertyKey, string>();

export const registerName = (key: PropertyKey, name: string): void => {
  effectNames.set(key, name);
};

export const registeredName = (key: PropertyKey): string | undefined => effectNames.get(key);

/** Display name for an op key: the registered name, else the key itself/description. */
export const nameOfKey = (key: PropertyKey): string =>
  typeof key === "string"
    ? key
    : (effectNames.get(key) ??
      (typeof key === "symbol" && key.description !== undefined ? key.description : String(key)));

export const FAIL_KEY = "fail" as const;
export const FAIL_ID = Symbol("fail");
registerName(FAIL_ID, FAIL_KEY);

export type AnyKyoot = Kyoot<any, any>;

export type RuntimeResume = ((value: any) => AnyKyoot) & {
  with: (program: AnyKyoot) => AnyKyoot;
};

export type OnOp = ((payload: any, resume: RuntimeResume, past: number) => AnyKyoot) & {
  local?: boolean;
  atomic?: boolean;
};

interface Pipeable {
  pipe<A>(this: A): A;
  pipe<A, B>(this: A, ab: (a: A) => B): B;
  pipe<A, B, C>(this: A, ab: (a: A) => B, bc: (b: B) => C): C;
  pipe<A, B, C, D>(this: A, ab: (a: A) => B, bc: (b: B) => C, cd: (c: C) => D): D;
  pipe<A, B, C, D, E>(
    this: A,
    ab: (a: A) => B,
    bc: (b: B) => C,
    cd: (c: C) => D,
    de: (d: D) => E,
  ): E;
  pipe<A, B, C, D, E, F>(
    this: A,
    ab: (a: A) => B,
    bc: (b: B) => C,
    cd: (c: C) => D,
    de: (d: D) => E,
    ef: (e: E) => F,
  ): F;
  pipe<A, B, C, D, E, F, G>(
    this: A,
    ab: (a: A) => B,
    bc: (b: B) => C,
    cd: (c: C) => D,
    de: (d: D) => E,
    ef: (e: E) => F,
    fg: (f: F) => G,
  ): G;
  pipe<A, B, C, D, E, F, G, H>(
    this: A,
    ab: (a: A) => B,
    bc: (b: B) => C,
    cd: (c: C) => D,
    de: (d: D) => E,
    ef: (e: E) => F,
    fg: (f: F) => G,
    gh: (g: G) => H,
  ): H;
}

export interface Kyoot<A, S extends Row = never> extends Pipeable {
  // Covariant phantom: a contravariant `(s: S) => void` breaks widening
  // from the empty row `never` to a wider row.
  readonly _?: () => S;

  map<B>(f: (a: A) => B): Kyoot<B, S>;

  flatMap<B, S2 extends Row>(f: (a: A) => Kyoot<B, S2>): Kyoot<B, S | S2>;

  [Symbol.iterator](): Iterator<Kyoot<unknown, S>, A, unknown>;
}

export type RowsOf<R> = R extends Kyoot<any, infer S> ? S : never;

export type ValueOf<R> = R extends Kyoot<infer A, any> ? A : never;

export type Body<A = unknown> = A | Kyoot<A, any> | Generator<AnyKyoot, A, any>;

export type BodyValue<R> =
  R extends Kyoot<infer V, any> ? V : R extends Generator<any, infer V, any> ? V : R;

export type BodyRow<R> =
  R extends Kyoot<any, infer S> ? S : R extends Generator<infer Y, any, any> ? RowsOf<Y> : never;
