export interface Op<Id, out P, in A> {
  readonly _id: Id;
  readonly payload: P;
  readonly resume: (answer: A) => void;
}

/**
 * Structural supertype for "is an op". NB: `Op<any, any, any>` does NOT work
 * here: with `in A` variance, Op<Id, E, never> is not assignable to it.
 */
export interface AnyOp {
  readonly _id: unknown;
  readonly payload: unknown;
  readonly resume: (answer: never) => void;
}

/** Row = union of op types. Empty program has row `never`. */
export type Row = AnyOp;
export type RowU = Row;

/** Effect identity: the unique token plus the display-name literal. */
export type OpId<Token, Name extends string> = {
  readonly _id: Token;
  readonly _name: Name;
};

export type TokenOf<O> = O extends { readonly _id: { readonly _id: infer T } }
  ? T
  : O extends { readonly _id: infer T }
    ? T
    : never;

export type NameOf<O> = O extends { readonly _id: { readonly _name: infer N } }
  ? N
  : O extends { readonly _name: infer N }
    ? N
    : string;

export type PayloadOf<O> = O extends { readonly payload: infer P } ? P : never;

export type AnswerOf<O> = O extends { readonly resume: (answer: infer A) => void } ? A : never;

type Unhandled<S> = { readonly "unhandled effects": S };

export type OnlyU<S> = [S] extends [never] ? unknown : Unhandled<S>;

export type OnlySubset<S, Allow> = [Exclude<S, Allow>] extends [never]
  ? unknown
  : Unhandled<Exclude<S, Allow>>;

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

export class KyootImpl<A, S extends Row = never> implements Kyoot<A, S> {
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

const toKyoot = (value: unknown): AnyKyoot => {
  if (value instanceof KyootImpl) return value;
  if (
    typeof value === "object" &&
    value !== null &&
    "next" in value &&
    "throw" in value &&
    typeof value.next === "function" &&
    typeof value.throw === "function"
  ) {
    return new KyootImpl("gen", () => value);
  }
  return new KyootImpl("pure", value);
};

export const succeed = <A>(value: A): Kyoot<A, never> => new KyootImpl("pure", value);

export const unit: Kyoot<void, never> = succeed(undefined);

export const sync = <A>(f: () => A): Kyoot<A, never> => unit.map(f) as never;

export const raise = (error: unknown): Kyoot<never, never> => new KyootImpl("raise", error);

export const makeOp = (key: PropertyKey, payload: unknown, skip = 0) =>
  new KyootImpl("op", key, payload, skip);

export const gen = <A, Y extends AnyKyoot>(
  f: () => Generator<Y, A, unknown>,
): Kyoot<A, RowsOf<Y>> => new KyootImpl("gen", f);

export const op =
  <A>() =>
  <const K extends string, P>(key: K, payload: P): Kyoot<A, Op<OpId<K, K>, P, A>> =>
    makeOp(key, payload) as Kyoot<A, Op<OpId<K, K>, P, A>>;

export const defer = <R>(f: () => R): Kyoot<BodyValue<R>, BodyRow<R>> =>
  unit.flatMap(() => toKyoot(f())) as unknown as Kyoot<BodyValue<R>, BodyRow<R>>;

export const catchDefect =
  <R>(f: (defect: unknown) => R) =>
  <A, S extends Row>(k: Kyoot<A, S>): Kyoot<A | BodyValue<R>, S | BodyRow<R>> =>
    new KyootImpl("catch", k, (d: unknown) => toKyoot(f(d))) as never;

export const ensuring =
  <B, S2 extends Row>(cleanup: Kyoot<B, S2>) =>
  <A, S extends Row>(k: Kyoot<A, S>): Kyoot<A, S | S2> =>
    new KyootImpl("ensure", k, cleanup) as never;

export interface Resume<A, C extends Row = never> {
  (value: A): Kyoot<never, never>;
  with<S2 extends Row>(
    program: Kyoot<A, S2> &
      ([S2] extends [never]
        ? unknown
        : [S2] extends [C]
          ? unknown
          : { readonly "outside contract": S2 }),
  ): Kyoot<never, never>;
}

type Performed<Id, P, A, C extends Row> = Kyoot<A, Op<Id, P, A> | C>;

type Interceptor<Id, P, A, C extends Row, Ret> = (
  payload: P,
  next: (payload: P) => Performed<Id, P, A, C>,
) => Ret;

export type Intercept<Id, P, A, C extends Row = never> = <Ret extends Body<A>>(
  f: Interceptor<Id, P, A, C, Ret>,
) => <B, S extends Row>(k: Kyoot<B, S>) => Kyoot<B, Exclude<S, Op<Id, P, A>> | BodyRow<Ret>>;

export const makeHandler = (key: PropertyKey, self: AnyKyoot, onOp: OnOp): AnyKyoot =>
  new KyootImpl("handler", self, key, onOp);

export interface InterceptOptions {
  readonly local?: boolean;
  readonly atomic?: boolean;
}

export const makeIntercept = <Id, P, A, C extends Row = never>(
  token: PropertyKey,
  opts?: InterceptOptions,
): Intercept<Id, P, A, C> => {
  const nexts: Array<(p: P) => never> = [];
  const nextPast = (past: number) => (nexts[past] ??= (p: P) => makeOp(token, p, past) as never);
  return ((f: Interceptor<Id, P, A, C, Body<A>>) => {
    const onOp: OnOp = (payload, resume, past) => resume.with(toKyoot(f(payload, nextPast(past))));
    if (opts?.local !== undefined) onOp.local = opts.local;
    if (opts?.atomic !== undefined) onOp.atomic = opts.atomic;
    return (k: AnyKyoot) => makeHandler(token, k, onOp);
  }) as Intercept<Id, P, A, C>;
};

/**
 * Handler-body ops at contract sites are delivered at the op site (via
 * resume.with on failure), not added to the outer row: strip contract
 * payloads from the handler body's row, keeping any residual payload.
 */
type StripContract<H extends AnyOp, C extends Row> = H extends unknown
  ? Extract<C, { readonly _id: H["_id"] }> extends infer CM
    ? [CM] extends [never]
      ? H
      : PayloadOf<H> extends PayloadOf<CM>
        ? never
        : [Exclude<PayloadOf<H>, PayloadOf<CM>>] extends [PayloadOf<H>]
          ? H
          : Op<H["_id"], Exclude<PayloadOf<H>, PayloadOf<CM>>, AnswerOf<H>>
    : never
  : never;

export type Handle<Id, P, A, R, C extends Row = never> = <B, S extends Row>(
  k: Kyoot<B, S>,
) => Kyoot<B, Exclude<S, Op<Id, P, A>> | StripContract<BodyRow<R>, C>>;

export type Control<Id, P, A, ROp> = <B, S extends Row>(
  k: Kyoot<B, S>,
) => Kyoot<B | BodyValue<ROp>, Exclude<S, Op<Id, P, A>> | BodyRow<ROp>>;

export interface DeclaredEffect<Id, P, A, C extends Row = never> {
  (...args: void extends P ? [payload?: P] : [payload: P]): Performed<Id, P, A, C>;
  readonly key: NameOf<Id>;
  readonly id: TokenOf<Id>;
  readonly _id: TokenOf<Id>;
  readonly handle: <R extends Body<A>>(onOp: (payload: P) => R) => Handle<Id, P, A, R, C>;
  readonly control: <ROp>(
    onOp: (payload: P, resume: Resume<A, C>) => ROp,
  ) => Control<Id, P, A, ROp>;
  readonly intercept: Intercept<Id, P, A, C>;
  readonly _effect?: (id: Id, p: P, a: A, c: C) => void;
}

export interface EffectSpec<P, A, C extends Row = never> {
  <Id extends symbol, const K extends string>(id: Id, key: K): DeclaredEffect<OpId<Id, K>, P, A, C>;
  readonly _spec?: (p: P, a: A, c: C) => void;
}

export const effect = <P, A, C extends Row = never>(): EffectSpec<P, A, C> =>
  ((token: PropertyKey, key: string) => {
    registerName(token, key);
    const perform = (payload?: P) => makeOp(token, payload) as Performed<symbol, P, A, C>;
    const handle =
      <R extends Body<A>>(onOp: (payload: P) => R) =>
      (k: AnyKyoot) => {
        const onOpRuntime: OnOp = (payload, resume) => {
          const onFail: OnOp = (e) => resume.with(makeOp(FAIL_ID, e));
          onFail.local = true;
          onFail.atomic = true;
          return makeHandler(FAIL_ID, toKyoot(onOp(payload)), onFail).flatMap(resume);
        };
        return makeHandler(token, k, onOpRuntime);
      };
    const control =
      <ROp>(onOp: (payload: P, resume: Resume<A, C>) => ROp) =>
      (k: AnyKyoot) =>
        makeHandler(token, k, ((payload: P, resume: unknown) =>
          toKyoot(onOp(payload, resume as Resume<A, C>))) as unknown as OnOp);
    return Object.assign(perform, {
      key,
      id: token,
      _id: token,
      handle,
      control,
      intercept: makeIntercept(token),
    });
  }) as EffectSpec<P, A, C>;
