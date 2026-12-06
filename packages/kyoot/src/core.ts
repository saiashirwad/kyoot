import type { AnyKyoot, Kyoot, OnOp, RowsOf, ValueOf } from "./model.ts";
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

// Lazy side effect: f runs each time the program runs; a throw is a defect at that point.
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

export const catchDefect = <A, S extends Row, B, S2 extends Row>(
  k: Kyoot<A, S>,
  f: (defect: unknown) => Kyoot<B, S2>,
): Kyoot<A | B, MergeAll<S | S2>> => new KyootImpl("catch", k, f);

export const ensuring = <A, S extends Row, S2 extends Row>(
  k: Kyoot<A, S>,
  cleanup: Kyoot<unknown, S2>,
): Kyoot<A, MergeAll<S | S2>> => new KyootImpl("ensure", k, cleanup);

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
) => Kyoot<B, MergeAll<Omit<S, K> | RowsOf<Ret>>>;

export type Intercept<K extends string, P, A, C extends Row = {}> = <Ret extends Kyoot<A, any>>(
  f: Interceptor<K, P, A, C, Ret>,
) => Interception<K, P, A, Ret>;

export const makeHandler = (key: PropertyKey, self: AnyKyoot, onOp: OnOp): AnyKyoot =>
  new KyootImpl("handler", self, key, onOp);

// A direct handler: returns a plain value (fast path, no mask) or a Kyoot whose value resumes
// the caller and whose typed failures land at the perform site.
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
    const onOp: OnOp = (payload, resume, past) => resume.with(f(payload, nextPast(past)));
    return (k) => makeHandler(key, k, onOp) as never;
  };
};

// Rows introduced by a direct handler, minus any declared site-injected effects C (such as fail)
// that are already tracked in the caller's row at the perform site.
type DirectRows<R, C> =
  R extends Kyoot<any, infer S>
    ? [keyof C] extends [never]
      ? S
      : Omit<S, keyof C> & {
          [
            K in keyof S & keyof C as [Exclude<Payload<S, K>, Payload<C, K>>] extends [never]
              ? never
              : K
          ]: Op<Exclude<Payload<S, K>, Payload<C, K>>, Answer<S, K>>;
        }
    : {};

export type Handle<K extends string, P, A, R, C extends Row = {}> = <
  B,
  S extends Row & { [k in K]?: Op<P, A> },
>(
  k: Kyoot<B, S>,
) => Kyoot<B, MergeAll<Omit<S, K> | DirectRows<R, C>>>;

export type Control<K extends string, P, A, ROp> = <B, S extends Row & { [k in K]?: Op<P, A> }>(
  k: Kyoot<B, S>,
) => Kyoot<B | ValueOf<ROp>, MergeAll<Omit<S, K> | RowsOf<ROp>>>;

export interface DeclaredEffect<K extends string, P, A, C extends Row = {}> {
  (payload: P): Performed<K, P, A, C>;
  readonly key: K;
  readonly handle: <R extends A | Kyoot<A, any>>(onOp: (payload: P) => R) => Handle<K, P, A, R, C>;
  readonly handleWith: <R extends A | Kyoot<A, any>>(
    make: () => (payload: P) => R,
  ) => Handle<K, P, A, R, C>;
  readonly control: <ROp extends AnyKyoot>(
    onOp: (payload: P, resume: Resume<A, C>) => ROp,
  ) => Control<K, P, A, ROp>;
  readonly controlWith: <ROp extends AnyKyoot>(
    make: () => (payload: P, resume: Resume<A, C>) => ROp,
  ) => Control<K, P, A, ROp>;
  readonly intercept: Intercept<K, P, A, C>;
}

export interface EffectSpec<P, A, C extends Row = {}> {
  <const K extends string>(key: K): DeclaredEffect<K, P, A, C>;
  readonly _spec?: (p: P, a: A, c: C) => void;
}

export const effect = <P, A, C extends Row = {}>(): EffectSpec<P, A, C> =>
  (<const K extends string>(key: K): DeclaredEffect<K, P, A, C> => {
    const perform = (payload: P) => makeOp(key, payload) as Performed<K, P, A, C>;
    const handle =
      <R extends A | Kyoot<A, any>>(onOp: (payload: P) => R): Handle<K, P, A, R, C> =>
      (k) =>
        makeHandler(key, k, makeDirect(onOp as (payload: any) => unknown)) as never;
    const handleWith =
      <R extends A | Kyoot<A, any>>(make: () => (payload: P) => R): Handle<K, P, A, R, C> =>
      (k) =>
        unit.flatMap(() =>
          makeHandler(key, k, makeDirect(make() as (payload: any) => unknown)),
        ) as never;
    const control =
      <ROp extends AnyKyoot>(
        onOp: (payload: P, resume: Resume<A, C>) => ROp,
      ): Control<K, P, A, ROp> =>
      (k) =>
        makeHandler(key, k, onOp as never) as never;
    const controlWith =
      <ROp extends AnyKyoot>(
        make: () => (payload: P, resume: Resume<A, C>) => ROp,
      ): Control<K, P, A, ROp> =>
      (k) =>
        unit.flatMap(() => makeHandler(key, k, make() as never)) as never;
    return Object.assign(perform, {
      key,
      handle,
      handleWith,
      control,
      controlWith,
      intercept: makeIntercept<K, P, A, C>(key),
    });
  }) as EffectSpec<P, A, C>;

// A declared effect, as effect<P, A, C>()(key) returns it.
type Declared = {
  readonly key: string;
  readonly handle: (...args: never) => unknown;
  readonly control: (...args: never) => unknown;
  readonly intercept: (...args: never) => unknown;
} & ((payload: never) => AnyKyoot);
type Effects = Record<string, Declared>;

// The runtime view of a declared effect, for the loops below.
type Wrap = (k: AnyKyoot) => AnyKyoot;
type Loose = {
  readonly key: string;
  readonly handle: (onOp: unknown) => Wrap;
  readonly intercept: (f: unknown) => Wrap;
};

type PayloadIn<E extends Declared> = Parameters<E>[0];
type AnswerIn<E extends Declared> = ValueOf<ReturnType<E>>;
type SiteRowIn<E extends Declared> = Omit<RowsOf<ReturnType<E>>, E["key"]>;
type HandlerIn<E extends Declared> = (
  payload: PayloadIn<E>,
) => AnswerIn<E> | Kyoot<AnswerIn<E>, any>;

// One handler per effect, keyed by the same names; payload and answer come from the declarations.
type Handlers<Es extends Effects> = { [N in keyof Es]: HandlerIn<Es[N]> };
// The row of a group: each effect's key mapped to its operation. Used to check the program's row.
type RowOf<Es extends Effects> = {
  [N in keyof Es as Es[N]["key"]]?: Op<PayloadIn<Es[N]>, AnswerIn<Es[N]>>;
};
type ReturnOf<F> = F extends (...args: never) => infer R ? R : never;
type DirectRowsOf<Es extends Effects, H extends Handlers<Es>> = {
  [N in keyof Es]: DirectRows<ReturnOf<H[N]>, SiteRowIn<Es[N]>>;
}[keyof Es];

// Handles a group of declared effects at once: one direct handler per effect, keyed by the same
// names. Plain return values take the fast path; Kyoot returns perform their effects and resume.
type HandleAll<Es extends Effects, H extends Handlers<Es>> = <B, S extends Row & RowOf<Es>>(
  k: Kyoot<B, S>,
) => Kyoot<B, MergeAll<Omit<S, Es[keyof Es]["key"]> | DirectRowsOf<Es, H>>>;

const handleAll =
  <const Es extends Effects, H extends Handlers<Es>>(effects: Es, handlers: H): HandleAll<Es, H> =>
  (k) =>
    Object.entries(effects as unknown as Record<string, Loose>).reduce(
      (acc, [n, e]) => e.handle(handlers[n])(acc),
      k as AnyKyoot,
    ) as never;

// Interceptors for some of a group's effects, keyed by name; the rest pass through untouched.
type Interceptors<Es extends Effects> = {
  [N in keyof Es]?: Parameters<Es[N]["intercept"]>[0];
};

type InterceptAll<Es extends Effects, H extends Interceptors<Es>> = <B, S extends Row>(
  k: Kyoot<B, S>,
) => Kyoot<
  B,
  MergeAll<
    | Omit<S, Es[keyof H & keyof Es]["key"]>
    | RowsOf<Extract<ReturnOf<NonNullable<H[keyof H]>>, AnyKyoot>>
  >
>;

const interceptAll =
  <const Es extends Effects, H extends Interceptors<Es>>(
    effects: Es,
    interceptors: H,
  ): InterceptAll<Es, H> =>
  (k) =>
    Object.entries(effects as unknown as Record<string, Loose>).reduce(
      (acc, [n, e]) => (interceptors[n] ? e.intercept(interceptors[n])(acc) : acc),
      k as AnyKyoot,
    ) as never;

type ServiceDefs = Record<string, EffectSpec<any, any, any>>;

type ServiceOp<Prefix extends string, N extends string, D> =
  D extends EffectSpec<infer P, infer A, infer C>
    ? DeclaredEffect<`${Prefix}/${N}`, P, A, C>
    : never;

type ServiceOps<Prefix extends string, Defs extends ServiceDefs> = {
  readonly [N in keyof Defs & string]: ServiceOp<Prefix, N, Defs[N]>;
};

export type Service<Prefix extends string, Defs extends ServiceDefs> = ServiceOps<Prefix, Defs> & {
  readonly handle: <H extends Handlers<ServiceOps<Prefix, Defs>>>(
    handlers: H,
  ) => HandleAll<ServiceOps<Prefix, Defs>, H>;
  readonly handleWith: <H extends Handlers<ServiceOps<Prefix, Defs>>>(
    make: () => H,
  ) => HandleAll<ServiceOps<Prefix, Defs>, H>;
  readonly intercept: <H extends Interceptors<ServiceOps<Prefix, Defs>>>(
    interceptors: H,
  ) => InterceptAll<ServiceOps<Prefix, Defs>, H>;
};

export const service = <const Prefix extends string, const Defs extends ServiceDefs>(
  prefix: Prefix,
  defs: Defs,
): Service<Prefix, Defs> => {
  const ops: Record<string, Declared> = {};
  for (const [name, def] of Object.entries(defs)) {
    ops[name] = def(`${prefix}/${name}`) as unknown as Declared;
  }
  const handle = (handlers: Record<string, unknown>) => handleAll(ops, handlers as never);
  const handleWith =
    (make: () => Record<string, unknown>) =>
    (k: AnyKyoot): AnyKyoot =>
      unit.flatMap(() => handle(make())(k as never));
  const intercept = (interceptors: Record<string, unknown>) =>
    interceptAll(ops, interceptors as never);
  return Object.assign({ ...ops }, { handle, handleWith, intercept }) as unknown as Service<
    Prefix,
    Defs
  >;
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
  ): Kyoot<A, MergeAll<Omit<S, K> | RowsOf<R>>> =>
    makeHandler(key, k, (payload, resume) => {
      const r = f(payload);
      return isKyoot(r) ? r.flatMap(() => resume(undefined)) : resume(undefined);
    }) as never;
