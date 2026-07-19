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

const GeneratorFunction = function* () {}.constructor;

const isGenFn = (f: unknown): f is (...args: any[]) => Generator<AnyKyoot, any, unknown> =>
  typeof f === "function" && f.constructor === GeneratorFunction;

const wrapGen =
  (f: (...args: any[]) => Generator<AnyKyoot, any, unknown>) =>
  (...args: any[]) =>
    gen(() => f(...args));

export type Body<A = unknown> = A | Kyoot<A, any> | Generator<AnyKyoot, A, any>;

export type BodyValue<R> =
  R extends Kyoot<infer V, any> ? V : R extends Generator<any, infer V, any> ? V : R;

export type BodyRow<R> =
  R extends Kyoot<any, infer S>
    ? S
    : R extends Generator<infer Y, any, any>
      ? MergeAll<RowsOf<Y>>
      : {};

export const lift = <Args extends readonly unknown[], R>(
  f: (...args: Args) => R,
): ((...args: Args) => Kyoot<BodyValue<R>, MergeAll<BodyRow<R>>>) =>
  (isGenFn(f)
    ? wrapGen(f)
    : (...args: Args) => {
        const r = f(...args);
        return isKyoot(r) ? r : succeed(r);
      }) as never;

export const defer = <R>(f: () => R): Kyoot<BodyValue<R>, MergeAll<BodyRow<R>>> =>
  unit.flatMap(lift(f)) as never;

export const perRun = <H extends (k: any) => any>(make: () => H): H =>
  ((k: AnyKyoot) => unit.flatMap(() => make()(k))) as H;

export const catchDefect =
  <R>(f: (defect: unknown) => R) =>
  <A, S extends Row>(k: Kyoot<A, S>): Kyoot<A | BodyValue<R>, MergeAll<S | BodyRow<R>>> =>
    new KyootImpl("catch", k, lift(f)) as never;

export type CleanupRow<C> =
  C extends Kyoot<any, infer S> ? S : C extends () => infer R ? BodyRow<R> : {};

export const ensuring =
  <C extends Kyoot<unknown, any> | (() => unknown)>(cleanup: C) =>
  <A, S extends Row>(k: Kyoot<A, S>): Kyoot<A, MergeAll<S | CleanupRow<C>>> =>
    new KyootImpl(
      "ensure",
      k,
      isKyoot(cleanup) ? cleanup : defer(cleanup as () => unknown),
    ) as never;

export interface Resume<A, C extends Row = Row> {
  (value: A): Kyoot<never, {}>;
  with<S extends Row & Partial<C>>(program: Kyoot<A, S> & Only<S, keyof C>): Kyoot<never, {}>;
}

type Performed<K extends string, P, A, C extends Row> = Kyoot<
  A,
  Simplify<{ [k in K]: Op<P, A> } & C>
>;

type Interceptor<K extends string, P, A, C extends Row, Ret> = (
  payload: P,
  next: (payload: P) => Performed<K, P, A, C>,
) => Ret;

type Interception<K extends string, P, A, Ret> = <B, S extends Row & { [k in K]?: Op<P, A> }>(
  k: Kyoot<B, S>,
) => Kyoot<B, MergeAll<Omit<S, K> | BodyRow<Ret>>>;

export type Intercept<K extends string, P, A, C extends Row = {}> = <Ret extends Body<A>>(
  f: Interceptor<K, P, A, C, Ret>,
) => Interception<K, P, A, Ret>;

export const makeHandler = (key: PropertyKey, self: AnyKyoot, onOp: OnOp): AnyKyoot =>
  new KyootImpl("handler", self, key, onOp);

const makeDirect = (direct: (payload: any) => unknown): OnOp => {
  const onOp: OnOp = () => unit;
  onOp.direct = direct;
  return onOp;
};

export const answering =
  <const K extends string, P, A>(
    key: K,
    answer: (payload: P) => A,
  ): Handle<K, P, A, Kyoot<never>> =>
  (k) =>
    makeHandler(key, k, makeDirect(answer as (payload: any) => unknown)) as never;

export const makeIntercept = <K extends string, P, A, C extends Row = {}>(
  key: K,
): Intercept<K, P, A, C> => {
  const nexts: Array<(p: P) => never> = [];
  const nextPast = (past: number) => (nexts[past] ??= (p: P) => makeOp(key, p, past) as never);
  return (f) => {
    const run = isGenFn(f) ? wrapGen(f) : f;
    const onOp: OnOp = (payload, resume, past) => {
      const r = run(payload, nextPast(past));
      return isKyoot(r) ? resume.with(r) : resume(r as A);
    };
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

type DirectRows<R, C> =
  R extends Kyoot<any, infer S>
    ? StripSite<S, C>
    : R extends Generator<infer Y, any, any>
      ? StripSite<MergeAll<RowsOf<Y>>, C>
      : {};

export type Handle<K extends string, P, A, R, C extends Row = {}> = <
  B,
  S extends Row & { [k in K]?: Op<P, A> },
>(
  k: Kyoot<B, S>,
) => Kyoot<B, MergeAll<Omit<S, K> | DirectRows<R, C>>>;

export type Control<K extends string, P, A, ROp> = <B, S extends Row & { [k in K]?: Op<P, A> }>(
  k: Kyoot<B, S>,
) => Kyoot<B | BodyValue<ROp>, MergeAll<Omit<S, K> | BodyRow<ROp>>>;

type IsVoid<A> = [A] extends [never] ? false : [A] extends [void] ? true : false;

export type Collect<K extends string, P> = <B, S extends Row & { [k in K]?: Op<P, void> }>(
  k: Kyoot<B, S>,
) => Kyoot<readonly [B, Array<Payload<S, K>>], MergeAll<Omit<S, K>>>;

export type Discard<K extends string, P> = <B, S extends Row & { [k in K]?: Op<P, void> }>(
  k: Kyoot<B, S>,
) => Kyoot<B, MergeAll<Omit<S, K>>>;

type VoidEffectExtras<K extends string, P> = {
  readonly collect: Collect<K, P>;
  readonly discard: Discard<K, P>;
};

interface DeclaredEffectBase<K extends string, P, A, C extends Row = {}> {
  (...args: void extends P ? [payload?: P] : [payload: P]): Performed<K, P, A, C>;
  readonly key: K;
  readonly handle: <R extends Body<A>>(onOp: (payload: P) => R) => Handle<K, P, A, R, C>;
  readonly control: <ROp>(onOp: (payload: P, resume: Resume<A, C>) => ROp) => Control<K, P, A, ROp>;
  readonly intercept: Intercept<K, P, A, C>;
  readonly _effect?: (p: P, a: A, c: C) => void;
}

export type DeclaredEffect<K extends string, P, A, C extends Row = {}> = DeclaredEffectBase<
  K,
  P,
  A,
  C
> &
  (IsVoid<A> extends true ? VoidEffectExtras<K, P> : {});

export interface EffectSpec<P, A, C extends Row = {}> {
  <const K extends string>(key: K): DeclaredEffect<K, P, A, C>;
  readonly _spec?: (p: P, a: A, c: C) => void;
}

export const effect = <P, A, C extends Row = {}>(): EffectSpec<P, A, C> =>
  (<const K extends string>(key: K): DeclaredEffect<K, P, A, C> => {
    const perform = (payload?: P) => makeOp(key, payload) as Performed<K, P, A, C>;
    const direct = <R>(onOp: (payload: P) => R) =>
      makeDirect(isGenFn(onOp) ? wrapGen(onOp) : (onOp as (payload: any) => unknown));
    const handle =
      <R extends Body<A>>(onOp: (payload: P) => R): Handle<K, P, A, R, C> =>
      (k) =>
        makeHandler(key, k, direct(onOp)) as never;
    const control =
      <ROp>(onOp: (payload: P, resume: Resume<A, C>) => ROp): Control<K, P, A, ROp> =>
      (k) =>
        makeHandler(key, k, lift(onOp) as unknown as OnOp) as never;
    return Object.assign(perform, {
      key,
      handle,
      control,
      intercept: makeIntercept<K, P, A, C>(key),
      collect: collect(key),
      discard: answering(key, () => undefined),
    }) as unknown as DeclaredEffect<K, P, A, C>;
  }) as EffectSpec<P, A, C>;

type SpecPayload<D> = D extends EffectSpec<infer P, any, any> ? P : never;
type SpecAnswer<D> = D extends EffectSpec<any, infer A, any> ? A : never;
type SpecSite<D> = D extends EffectSpec<any, any, infer C> ? C : never;

type ServiceDefs = Record<string, EffectSpec<any, any, any>>;

type Handlers<Defs extends ServiceDefs> = {
  [N in keyof Defs]: (payload: SpecPayload<Defs[N]>) => Body<SpecAnswer<Defs[N]>>;
};

type RowOf<Prefix extends string, Defs extends ServiceDefs> = {
  [N in keyof Defs & string as `${Prefix}/${N}`]?: Op<SpecPayload<Defs[N]>, SpecAnswer<Defs[N]>>;
};

type ReturnOf<F> = F extends (...args: never) => infer R ? R : never;

type DirectRowsOf<Defs extends ServiceDefs, H extends Handlers<Defs>> = {
  [N in keyof Defs]: DirectRows<ReturnOf<H[N]>, SpecSite<Defs[N]>>;
}[keyof Defs];

type HandleAll<Prefix extends string, Defs extends ServiceDefs, H extends Handlers<Defs>> = <
  B,
  S extends Row & RowOf<Prefix, Defs>,
>(
  k: Kyoot<B, S>,
) => Kyoot<B, MergeAll<Omit<S, `${Prefix}/${keyof Defs & string}`> | DirectRowsOf<Defs, H>>>;

type Interceptors<Prefix extends string, Defs extends ServiceDefs> = {
  [N in keyof Defs & string]?: Parameters<
    Intercept<`${Prefix}/${N}`, SpecPayload<Defs[N]>, SpecAnswer<Defs[N]>, SpecSite<Defs[N]>>
  >[0];
};

type InterceptAll<
  Prefix extends string,
  Defs extends ServiceDefs,
  H extends Interceptors<Prefix, Defs>,
> = <B, S extends Row>(
  k: Kyoot<B, S>,
) => Kyoot<
  B,
  MergeAll<
    | Omit<S, `${Prefix}/${keyof H & keyof Defs & string}`>
    | BodyRow<ReturnOf<NonNullable<H[keyof H]>>>
  >
>;

type ServiceOp<Prefix extends string, N extends string, D> =
  D extends EffectSpec<infer P, infer A, infer C>
    ? DeclaredEffect<`${Prefix}/${N}`, P, A, C>
    : never;

type ServiceOps<Prefix extends string, Defs extends ServiceDefs> = {
  readonly [N in keyof Defs & string]: ServiceOp<Prefix, N, Defs[N]>;
};

export type Service<Prefix extends string, Defs extends ServiceDefs> = ServiceOps<Prefix, Defs> & {
  readonly handle: <H extends Handlers<Defs>>(handlers: H) => HandleAll<Prefix, Defs, H>;
  readonly intercept: <H extends Interceptors<Prefix, Defs>>(
    interceptors: H,
  ) => InterceptAll<Prefix, Defs, H>;
};

type Wrap = (k: AnyKyoot) => AnyKyoot;
type Loose = {
  readonly key: string;
  readonly handle: (onOp: unknown) => Wrap;
  readonly intercept: (f: unknown) => Wrap;
};

export const service = <const Prefix extends string, const Defs extends ServiceDefs>(
  prefix: Prefix,
  defs: Defs,
): Service<Prefix, Defs> => {
  const ops: Record<string, Loose> = {};
  for (const [name, def] of Object.entries(defs)) {
    ops[name] = def(`${prefix}/${name}`) as unknown as Loose;
  }
  const handle = (handlers: Record<string, unknown>) => (k: AnyKyoot) =>
    Object.entries(ops).reduce((acc, [n, e]) => e.handle(handlers[n])(acc), k);
  const intercept = (interceptors: Record<string, unknown>) => (k: AnyKyoot) =>
    Object.entries(ops).reduce(
      (acc, [n, e]) => (interceptors[n] ? e.intercept(interceptors[n])(acc) : acc),
      k,
    );
  return Object.assign({ ...ops }, { handle, intercept }) as unknown as Service<Prefix, Defs>;
};

export const collect =
  <const K extends string>(key: K) =>
  <A, S extends Row & { [k in K]?: Op<unknown, void> }>(
    k: Kyoot<A, S>,
  ): Kyoot<readonly [A, Array<Payload<S, K>>], MergeAll<Omit<S, K>>> =>
    gen(function* () {
      const payloads: unknown[] = [];
      const a = yield* makeHandler(key, k, (payload, resume) => {
        payloads.push(payload);
        return resume(undefined);
      });
      return [a, payloads] as const;
    }) as never;

export const forEach =
  <const K extends string, P, R>(key: K, f: (payload: P) => R) =>
  <A, S extends Row & { [k in K]?: Op<P, void> }>(
    k: Kyoot<A, S>,
  ): Kyoot<A, MergeAll<Omit<S, K> | BodyRow<R>>> => {
    const run = isGenFn(f) ? wrapGen(f) : f;
    return makeHandler(key, k, (payload, resume) => {
      const r = run(payload);
      return isKyoot(r) ? r.flatMap(() => resume(undefined)) : resume(undefined);
    }) as never;
  };
