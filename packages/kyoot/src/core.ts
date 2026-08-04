// Rows: which effects a program performs, as a type.

/**
 * One operation: its name, what it sends, what it gets back, and how it can fail. A row is a union
 * of these, and a program that performs nothing has the row `never`.
 */
export interface Op<Key extends string, out P, in A, in E = never> {
  readonly key: Key;
  readonly payload: P;
  readonly resume: (answer: A) => void;
  readonly fail: (error: E) => void;
}

/** The widest op, and so the bound of every row. A and E are inputs, so it takes neither. */
export type Row = Op<string, unknown, never>;

/** The name of a failure. It has no slash, so no declared op can have it. */
export const FAIL = "fail";
export type FailOp<E> = Op<typeof FAIL, E, never>;

/** The row of something that can fail with E, which is empty if E is `never`. */
export type FailRow<E> = [E] extends [never] ? never : FailOp<E>;
export type FailureOf<S extends Row> = S extends FailOp<infer E> ? E : never;
export type WithoutFail<S extends Row> = Exclude<S, FailOp<unknown>>;

/** `unknown` if the row holds nothing but `Allowed`, else an error that names the rest. */
export type Only<S extends Row, Allowed extends Row = never> = [Exclude<S, Allowed>] extends [never]
  ? unknown
  : { readonly "unhandled effects": Exclude<S, Allowed>["key"] };

/**
 * What is left of a row once `Handled` is handled. A handler answers by name, so it would also be
 * given an op that shares the name but not the signature. Such an op turns into one that nothing
 * can handle, and the program can't run.
 */
type Without<S extends Row, Handled extends Row> = S extends { readonly key: Handled["key"] }
  ? S extends Handled
    ? never
    : Op<`'${S["key"]}' is declared twice, with different types`, unknown, never>
  : S;

// Programs.

interface Pipeable {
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

/** A program that ends with an A, after performing the effects in S. Nothing runs until a driver runs it. */
export interface Kyoot<A, S extends Row = never> extends Pipeable {
  /** S is an output: a contravariant one would keep the empty row from widening. */
  readonly _row?: () => S;

  map<B>(f: (a: A) => B): Kyoot<B, S>;

  flatMap<B, S2 extends Row>(f: (a: A) => Kyoot<B, S2>): Kyoot<B, S | S2>;

  /**
   * To TypeScript, `yield*` yields the ops themselves. They differ in `key`, so it can tell them
   * apart at a glance, where it would have to compare a few hundred programs pair by pair.
   */
  [Symbol.iterator](): Iterator<S, A, unknown>;
}

export type AnyKyoot = Kyoot<any, any>;
export type RowOf<K> = K extends Kyoot<any, infer S> ? S : never;
export type ValueOf<K> = K extends Kyoot<infer A, any> ? A : never;

/** Any op but a failure: a declared op always has a slash in its name. */
type AnyEffect = Op<`${string}/${string}`, unknown, never>;

/**
 * What a callback may return: the answer, a program that computes it, or a generator. It can use any
 * effect, but fail only with E. An answer that is itself a program has to come wrapped in one.
 */
export type Body<A = unknown, E = any> = 0 extends 1 & A
  ? any
  : [A] extends [AnyKyoot | Generator<any, any, any>]
    ? Kyoot<A, AnyEffect | FailOp<E>>
    : A | Kyoot<A, AnyEffect | FailOp<E>> | Generator<AnyEffect | FailOp<E>, A, any>;

export type BodyValue<R> =
  R extends Kyoot<infer A, any> ? A : R extends Generator<any, infer A, any> ? A : R;

export type BodyRow<R> =
  R extends Kyoot<any, infer S>
    ? S
    : R extends Generator<infer S extends Row, any, any>
      ? S
      : never;

/** Answers ops by name. The result either resumes the program at `op`, or replaces the program. */
export type Handlers = Readonly<Record<string, (payload: any, op: object) => AnyKyoot>>;

type Node =
  | { readonly tag: "pure"; readonly a: unknown }
  | { readonly tag: "raise"; readonly a: unknown }
  | { readonly tag: "op"; readonly a: string; readonly b: unknown }
  | { readonly tag: "gen"; readonly a: Generator<AnyKyoot, unknown, unknown> }
  | { readonly tag: "flatMap"; readonly a: AnyKyoot; readonly b: (a: unknown) => AnyKyoot }
  | { readonly tag: "handler"; readonly a: AnyKyoot; readonly b: Handlers }
  | { readonly tag: "catch"; readonly a: AnyKyoot; readonly b: (defect: unknown) => AnyKyoot }
  | { readonly tag: "ensure"; readonly a: AnyKyoot; readonly b: AnyKyoot }
  | { readonly tag: "resume"; readonly a: object; readonly b: AnyKyoot };

class KyootNode {
  readonly tag: Node["tag"];
  readonly a: unknown;
  readonly b: unknown;

  constructor(tag: Node["tag"], a: unknown, b?: unknown) {
    this.tag = tag;
    this.a = a;
    this.b = b;
  }

  map(f: (a: any) => unknown): KyootNode {
    return new KyootNode("flatMap", this, (a: unknown) => succeed(f(a)));
  }

  flatMap(f: (a: any) => AnyKyoot): KyootNode {
    return new KyootNode("flatMap", this, f);
  }

  pipe(...fns: ReadonlyArray<(x: any) => any>): any {
    return fns.reduce((value, f) => f(value), this);
  }

  *[Symbol.iterator](): Generator<this, unknown> {
    return yield this;
  }
}

const make = (tag: Node["tag"], a: unknown, b?: unknown): any => new KyootNode(tag, a, b);

/** A program as the machine sees it. */
export const node = (k: AnyKyoot): Node => k as unknown as Node;

export const isKyoot = (value: unknown): value is AnyKyoot => value instanceof KyootNode;

const isGenerator = (value: unknown): value is Generator<AnyKyoot, unknown, unknown> =>
  typeof value === "object" &&
  value !== null &&
  "next" in value &&
  typeof value.next === "function" &&
  "throw" in value &&
  typeof value.throw === "function";

/** What a callback returned, as a program. */
export const toKyoot = (body: unknown): AnyKyoot =>
  isKyoot(body) ? body : isGenerator(body) ? make("gen", body) : make("pure", body);

export const succeed = <A>(value: A): Kyoot<A> => make("pure", value);

export const unit: Kyoot<void> = succeed(undefined);

export const raise = (error: unknown): Kyoot<never> => make("raise", error);

export const perform = (key: string, payload: unknown): AnyKyoot => make("op", key, payload);

export const install =
  (handlers: Handlers) =>
  (k: AnyKyoot): AnyKyoot =>
    make("handler", k, handlers);

/** Continues the program that is waiting at `op`, with `program` in the op's place. */
export const resumeAt = (op: object, program: AnyKyoot): AnyKyoot => make("resume", op, program);

/** Calls `f` each time the program runs, and carries on with what it returns. */
export const defer = <R>(f: () => R): Kyoot<BodyValue<R>, BodyRow<R>> =>
  unit.flatMap(() => toKyoot(f())) as never;

export const gen: <A, S extends Row = never>(f: () => Generator<S, A, unknown>) => Kyoot<A, S> =
  defer as never;

/** Runs `cleanup` when the program ends, whichever way it ends. Interrupts wait for it to finish. */
export const ensuring =
  <R>(cleanup: () => R) =>
  <A, S extends Row>(k: Kyoot<A, S>): Kyoot<A, S | BodyRow<R>> =>
    make("ensure", k, defer(cleanup));

/** Recovers from what the program throws. `Fail.catchAll` is for what it fails with. */
export const catchDefect =
  <R>(f: (defect: unknown) => R) =>
  <A, S extends Row>(k: Kyoot<A, S>): Kyoot<A | BodyValue<R>, S | BodyRow<R>> =>
    make("catch", k, (defect: unknown) => toKyoot(f(defect)));

// Effects: declaring ops, and handling them.

declare const signature: unique symbol;

/** The signature of an op that hasn't been given a name yet. */
export interface OpSpec<P, A, E> {
  readonly [signature]?: readonly [payload: P, answer: A, failure: E];
}

/** An op that sends a P and gets back an A, unless it fails with an E. */
export function op(): OpSpec<void, void, never>;
export function op<P, A = void, E = never>(): OpSpec<P, A, E>;
export function op(): OpSpec<any, any, any> {
  return {};
}

export interface Resume<A, E = never> {
  (answer: A): Kyoot<never>;
  /** Runs `program` where the op was performed, and answers with its value or its failure. */
  with(program: Kyoot<A, FailRow<E>>): Kyoot<never>;
}

/** Handles some of a program's ops. The ones its answers perform go in their place. */
export type Handler<Handled extends Row, Performed extends Row, B = never> = <A, S extends Row>(
  k: Kyoot<A, S>,
) => Kyoot<A | B, Without<S, Handled> | Performed>;

/** An op with a name. Call it to perform it. */
export interface EffectOp<Key extends string, P, A, E = never> {
  (payload: P): Kyoot<A, Op<Key, P, A, E> | FailRow<E>>;

  readonly key: Key;

  /** Answers the op. Performing it again from in here reaches the next handler out. */
  handle<R extends Body<A, E>>(
    answer: (payload: P) => R,
  ): Handler<Op<Key, P, A, E>, WithoutFail<BodyRow<R>>>;

  /** Decides whether the program goes on. If `resume` isn't used, what `f` returns is its result. */
  control<R>(
    f: (payload: P, resume: Resume<A, E>) => R,
  ): Handler<Op<Key, P, A, E>, BodyRow<R>, BodyValue<R>>;
}

type OpSpecs = Readonly<Record<string, OpSpec<any, any, any>>>;

/** The ops named by K, one by one: `K extends` makes this a union and not a single merged op. */
type NamedOp<Name extends string, Ops, K> = K extends keyof Ops & string
  ? Ops[K] extends OpSpec<infer P, infer A, infer E>
    ? Op<`${Name}/${K}`, P, A, E>
    : never
  : never;

/** Answers for some of an effect's ops. The others stay in the program's row. */
type Answers<Ops> = {
  readonly [K in keyof Ops]?: Ops[K] extends OpSpec<infer P, infer A, infer E>
    ? (payload: P) => Body<A, E>
    : never;
};

type PerformedBy<Given> = {
  [K in keyof Given]: Given[K] extends (payload: never) => infer R
    ? WithoutFail<BodyRow<R>>
    : never;
}[keyof Given];

export type Effect<Name extends string, Ops> = {
  readonly [K in keyof Ops]: Ops[K] extends OpSpec<infer P, infer A, infer E>
    ? EffectOp<`${Name}/${K & string}`, P, A, E>
    : never;
} & {
  /** Answers several ops at once. Performing any of them from in here reaches the next handler out. */
  handle<Given extends Answers<Ops>>(
    answers: Given & { readonly [K in Exclude<keyof Given, keyof Ops>]: never },
  ): Handler<NamedOp<Name, Ops, keyof Given>, PerformedBy<Given>>;
};

type AsOp<T> = T extends EffectOp<infer Key, infer P, infer A, infer E> ? Op<Key, P, A, E> : never;

/** The row of an op, or of a whole effect, for writing down the type of a program. */
export type OpsOf<T> = AsOp<T> extends never ? { [K in keyof T]: AsOp<T[K]> }[keyof T] : AsOp<T>;

/** Runs the answer outside the handler, then resumes with its value, or fails the op with its failure. */
const answering =
  (answer: (payload: any) => unknown): Handlers[string] =>
  (payload, op) => {
    const body = answer(payload);
    if (!isKyoot(body) && !isGenerator(body)) return resumeAt(op, succeed(body));
    return install({ [FAIL]: (error) => resumeAt(op, perform(FAIL, error)) })(
      toKyoot(body),
    ).flatMap((value) => resumeAt(op, succeed(value)));
  };

const declare = (key: string) =>
  Object.assign((payload?: unknown) => perform(key, payload), {
    key,
    handle: (answer: (payload: any) => unknown) => install({ [key]: answering(answer) }),
    control: (f: (payload: any, resume: unknown) => unknown) =>
      install({
        [key]: (payload, op) => {
          const resume = (value: unknown) => resumeAt(op, succeed(value));
          resume.with = (program: AnyKyoot) => resumeAt(op, program);
          return toKyoot(f(payload, resume));
        },
      }),
  });

/**
 * Declares an effect as a group of ops. An op's name, such as `db/get`, is its identity: two
 * declarations with the same names and signatures are the same effect.
 */
export const effect = <const Name extends string, const Ops extends OpSpecs>(
  name: Name,
  ops: Ops & { readonly handle?: never },
): Effect<Name, Ops> => {
  const declared = Object.keys(ops).map((op) => [op, declare(`${name}/${op}`)] as const);
  const handle = (answers: Readonly<Record<string, (payload: any) => unknown>>) =>
    install(
      Object.fromEntries(
        declared
          .filter(([op]) => answers[op] !== undefined)
          .map(([op, { key }]) => [key, answering((payload) => answers[op]!(payload))]),
      ),
    );
  return { ...Object.fromEntries(declared), handle } as never;
};
