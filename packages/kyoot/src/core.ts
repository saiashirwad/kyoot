import { FAIL_KEY } from "./model.ts";
import type { AnyKyoot, Kyoot, OnOp, RowsOf } from "./model.ts";
import type { Answer, MergeAll, Only, Op, Payload, Row, Simplify } from "./types.ts";

type RuntimeNode =
  | { readonly _tag: "pure"; readonly a: unknown }
  | { readonly _tag: "map"; readonly a: AnyKyoot; readonly b: (a: unknown) => unknown }
  | { readonly _tag: "flatMap"; readonly a: AnyKyoot; readonly b: (a: unknown) => AnyKyoot }
  | { readonly _tag: "gen"; readonly a: () => Generator<AnyKyoot, unknown, unknown> }
  | { readonly _tag: "op"; readonly a: PropertyKey; readonly b: unknown; readonly c: number }
  | { readonly _tag: "handler"; readonly a: AnyKyoot; readonly b: PropertyKey; readonly c: OnOp }
  | { readonly _tag: "catch"; readonly a: AnyKyoot; readonly b: (d: unknown) => AnyKyoot }
  | { readonly _tag: "ensure"; readonly a: AnyKyoot; readonly b: AnyKyoot }
  | { readonly _tag: "resume" | "resumeWith"; readonly a: unknown; readonly b: unknown }
  | { readonly _tag: "raise"; readonly a: unknown };

class KyootIterator<A, S extends Row> implements Iterator<Kyoot<unknown, S>, A, unknown> {
  private used = false;
  done = false;
  value: unknown;

  constructor(k: Kyoot<unknown, S>) {
    this.value = k;
  }

  next(v?: unknown): IteratorResult<Kyoot<unknown, S>, A> {
    if (this.used) {
      this.done = true;
      this.value = v;
    } else {
      this.used = true;
    }
    return this as unknown as IteratorResult<Kyoot<unknown, S>, A>;
  }

  throw(e: unknown): IteratorResult<Kyoot<unknown, S>, A> {
    throw e;
  }
}

export class KyootImpl<A, S extends Row = {}> implements Kyoot<A, S> {
  readonly _tag: RuntimeNode["_tag"];
  readonly a: unknown;
  readonly b: unknown;
  readonly c: unknown;

  constructor(_tag: RuntimeNode["_tag"], a: unknown, b?: unknown, c?: unknown) {
    this._tag = _tag;
    this.a = a;
    this.b = b;
    this.c = c;
  }

  map(mapper: (a: A) => any): any {
    return new KyootImpl("map", this, mapper);
  }

  flatMap(mapper: (a: A) => AnyKyoot): any {
    return new KyootImpl("flatMap", this, mapper);
  }

  pipe(...fns: Array<(x: any) => any>): any {
    return fns.reduce((value, fn) => fn(value), this);
  }

  [Symbol.iterator]() {
    return new KyootIterator<A, S>(this);
  }
}

export const node = (k: AnyKyoot): RuntimeNode => k as unknown as RuntimeNode;

export const isKyoot = (value: unknown): value is AnyKyoot => value instanceof KyootImpl;

export const succeed = <A>(value: A): Kyoot<A, {}> => new KyootImpl("pure", value);

export const unit: Kyoot<void, {}> = succeed(undefined);

export const sync = <A>(f: () => A): Kyoot<A, {}> => unit.map(f) as never;

export const raise = (error: unknown): Kyoot<never, {}> => new KyootImpl("raise", error);

export const makeOp = (key: PropertyKey, payload: unknown, skip = 0) =>
  new KyootImpl("op", key, payload, skip);

export const gen = <A, Y extends AnyKyoot>(
  f: () => Generator<Y, A, unknown>,
): Kyoot<A, MergeAll<RowsOf<Y>>> => new KyootImpl("gen", f);

export const op =
  <A>() =>
  <const K extends string, P>(key: K, payload: P): Kyoot<A, { [k in K]: Op<P, A> }> =>
    makeOp(key, payload) as Kyoot<A, { [k in K]: Op<P, A> }>;

export const defer = <A, S extends Row>(f: () => Kyoot<A, S>): Kyoot<A, S> =>
  unit.flatMap(f) as unknown as Kyoot<A, S>;

export const catchDefect =
  <B, S2 extends Row>(f: (defect: unknown) => Kyoot<B, S2>) =>
  <A, S extends Row>(k: Kyoot<A, S>): Kyoot<A | B, MergeAll<S | S2>> =>
    new KyootImpl("catch", k, f) as never;

export const ensuring =
  <B, S2 extends Row>(cleanup: Kyoot<B, S2>) =>
  <A, S extends Row>(k: Kyoot<A, S>): Kyoot<A, MergeAll<S | S2>> =>
    new KyootImpl("ensure", k, cleanup) as never;

export interface Resume<A, C extends Row = Row> {
  (value: A): Kyoot<never, {}>;
  with<S extends Row & Partial<C>>(program: Kyoot<A, S> & Only<S, keyof C>): Kyoot<never, {}>;
}

type Performed<K extends string, P, A, C extends Row> = Kyoot<
  A,
  Simplify<{ [k in K]: Op<P, A> } & C>
>;

type Interceptor<K extends string, P, A, C extends Row, S2 extends Row> = (
  payload: P,
  next: (payload: P) => Performed<K, P, A, C>,
) => Kyoot<A, S2>;

type Interception<K extends string, P, A, S2 extends Row> = <
  B,
  S extends Row & { [k in K]?: Op<P, A> },
>(
  k: Kyoot<B, S>,
) => Kyoot<B, MergeAll<Omit<S, K> | S2>>;

export type Intercept<K extends string, P, A, C extends Row = {}> = <S2 extends Row>(
  f: Interceptor<K, P, A, C, S2>,
) => Interception<K, P, A, S2>;

export const makeHandler = (key: PropertyKey, self: AnyKyoot, onOp: OnOp): AnyKyoot =>
  new KyootImpl("handler", self, key, onOp);

const handleOnOp = <P, A, S2 extends Row>(cb: (payload: P) => Kyoot<A, S2>): OnOp => {
  const onOp: OnOp = (payload, resume) => {
    const r = cb(payload);
    const onFail: OnOp = (e) => resume.with(makeOp(FAIL_KEY, e));
    onFail.local = true;
    onFail.atomic = true;
    return makeHandler(FAIL_KEY, r, onFail).flatMap(resume);
  };
  return onOp;
};

export interface InterceptOptions {
  readonly local?: boolean;
  readonly atomic?: boolean;
}

export const makeIntercept = <K extends string, P, A, C extends Row = {}>(
  key: K,
  opts?: InterceptOptions,
): Intercept<K, P, A, C> => {
  const nexts: Array<(p: P) => never> = [];
  const nextPast = (past: number) => (nexts[past] ??= (p: P) => makeOp(key, p, past) as never);
  return (f) => {
    const onOp: OnOp = (payload, resume, past) => resume.with(f(payload, nextPast(past)));
    if (opts?.local !== undefined) onOp.local = opts.local;
    if (opts?.atomic !== undefined) onOp.atomic = opts.atomic;
    return (k) => makeHandler(key, k, onOp) as never;
  };
};

type StripSite<S extends Row, C> = [keyof C] extends [never]
  ? S
  : Omit<S, keyof C> & {
      [
        K in keyof S & keyof C as [Exclude<Payload<S, K>, Payload<C, K>>] extends [never]
          ? never
          : K
      ]: Op<Exclude<Payload<S, K>, Payload<C, K>>, Answer<S, K>>;
    };

type DirectRows<R, C> = R extends Kyoot<any, infer S> ? StripSite<S, C> : {};

export type Handle<K extends string, P, A, R, C extends Row = {}> = <
  B,
  S extends Row & { [k in K]?: Op<P, A> },
>(
  k: Kyoot<B, S>,
) => Kyoot<B, MergeAll<Omit<S, K> | DirectRows<R, C>>>;

type ControlValue<ROp> = ROp extends Kyoot<infer V, any> ? V : never;

type ControlRow<ROp> = ROp extends Kyoot<any, infer S> ? S : {};

export type Control<K extends string, P, A, ROp> = <B, S extends Row & { [k in K]?: Op<P, A> }>(
  k: Kyoot<B, S>,
) => Kyoot<B | ControlValue<ROp>, MergeAll<Omit<S, K> | ControlRow<ROp>>>;

export interface DeclaredEffect<K extends string, P, A, C extends Row = {}> {
  (...args: void extends P ? [payload?: P] : [payload: P]): Performed<K, P, A, C>;
  readonly key: K;
  readonly handle: <S2 extends Row>(
    onOp: (payload: P) => Kyoot<A, S2>,
  ) => Handle<K, P, A, Kyoot<A, S2>, C>;
  readonly control: <ROp extends Kyoot<any, any>>(
    onOp: (payload: P, resume: Resume<A, C>) => ROp,
  ) => Control<K, P, A, ROp>;
  readonly intercept: Intercept<K, P, A, C>;
  readonly _effect?: (p: P, a: A, c: C) => void;
}

export interface EffectSpec<P, A, C extends Row = {}> {
  <const K extends string>(key: K): DeclaredEffect<K, P, A, C>;
  readonly _spec?: (p: P, a: A, c: C) => void;
}

export const effect = <P, A, C extends Row = {}>(): EffectSpec<P, A, C> =>
  (<const K extends string>(key: K): DeclaredEffect<K, P, A, C> => {
    const perform = (payload?: P) => makeOp(key, payload) as Performed<K, P, A, C>;
    const handle =
      <S2 extends Row>(onOp: (payload: P) => Kyoot<A, S2>): Handle<K, P, A, Kyoot<A, S2>, C> =>
      (k) =>
        makeHandler(key, k, handleOnOp(onOp)) as never;
    const control =
      <ROp extends Kyoot<any, any>>(
        onOp: (payload: P, resume: Resume<A, C>) => ROp,
      ): Control<K, P, A, ROp> =>
      (k) =>
        makeHandler(key, k, onOp as unknown as OnOp) as never;
    return Object.assign(perform, {
      key,
      handle,
      control,
      intercept: makeIntercept<K, P, A, C>(key),
    }) as unknown as DeclaredEffect<K, P, A, C>;
  }) as EffectSpec<P, A, C>;
