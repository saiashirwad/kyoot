import type { Frame, Machine, Scope, Waiting } from "./machine.ts";
import type { AnyEffect, FailOp, Row } from "./row.ts";

/** A program that performs the effects in S and ends with an A. Nothing happens until it is run. */
export interface Kyoot<A, S extends Row = never> extends Pipeable {
  /** S is an output: a contravariant one would keep the empty row from widening. */
  readonly _row?: () => S;

  map<B>(f: (value: A) => B): Kyoot<B, S>;

  /** The defaults are for an `f` that only throws. */
  flatMap<B = never, S2 extends Row = never>(f: (value: A) => Kyoot<B, S2>): Kyoot<B, S | S2>;

  /**
   * To TypeScript, `yield*` yields the ops themselves. They differ in `key`, so it can tell them
   * apart at a glance, where it would have to compare a few hundred programs pair by pair.
   */
  [Symbol.iterator](): Iterator<S, A, unknown>;
}

export type AnyKyoot = Kyoot<any, any>;
export type RowOf<K> = K extends Kyoot<any, infer S> ? S : never;
export type ValueOf<K> = K extends Kyoot<infer A, any> ? A : never;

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

/** A program is its first step: what it does to the machine, and which program comes after that. */
export class Program {
  readonly start: (m: Machine) => unknown;

  constructor(start: (m: Machine) => unknown) {
    this.start = start;
  }

  map(f: (value: any) => unknown): any {
    return within(this, { value: (value) => succeed(f(value)) });
  }

  flatMap(f: (value: any) => unknown): any {
    return within(this, { value: f });
  }

  pipe(...fns: ReadonlyArray<(x: any) => any>): any {
    return fns.reduce((x, f) => f(x), this);
  }

  *[Symbol.iterator](): Generator<any, any> {
    return yield this;
  }
}

const program = (start: (m: Machine) => unknown): any => new Program(start);

/** Runs `k`, with `frame` to say what happens when it is over. */
const within = (k: unknown, frame: Frame): any =>
  program((m) => {
    m.stack.push(frame);
    return k;
  });

export const succeed = <A>(value: A): Kyoot<A> => program((m) => m.finish(value));

/** Throws. The machine can tell this from other programs, because an error outlives a cancel. */
export class Raise extends Program {
  readonly error: unknown;

  constructor(error: unknown) {
    super((m) => m.fail(error));
    this.error = error;
  }
}

export const raise = (error: unknown): Kyoot<never> => new Raise(error) as never;

export const perform = (key: string, payload: unknown): AnyKyoot =>
  program((m) => m.perform(key, payload));

/** Answers ops by name. The result either resumes the program at `op`, or replaces the program. */
export type Handlers = Readonly<Record<string, (payload: any, op: Waiting) => unknown>>;

export const install =
  (handlers: Handlers, origin?: Scope) =>
  (k: AnyKyoot): AnyKyoot =>
    program((m) => {
      m.enter(handlers, origin);
      return k;
    });

/** Runs `cleanup` when the program above this ends, whichever way it ends. */
const cleaning = (cleanup: () => AnyKyoot): Frame => ({
  value: (value, m) => m.cleanUp(cleanup, { index: Infinity, then: succeed(value) }),
  error: (error, m) => m.cleanUp(cleanup, { index: Infinity, then: raise(error) }),
  cancel: cleanup,
});

/** Installs handlers that can end the program in there. That takes along the fibers it forked. */
export const enclose =
  (handlers: Handlers) =>
  (k: AnyKyoot): AnyKyoot =>
    program((m) => {
      const close = () => (scope.forked ? perform("fiber/close", scope) : succeed(undefined));
      m.stack.push(cleaning(close));
      const scope = m.enter(handlers);
      return k;
    });

/** Continues the program that is waiting at `op`, with `k` in the op's place. */
export const resumeAt = (op: Waiting, k: unknown): AnyKyoot => program((m) => m.answer(op, k));

/** Ends the program in a scope, with `k` in its place. */
export const end = (scope: Scope, k: unknown): AnyKyoot => program((m) => m.unwind(scope.exit(k)));

export const halt: AnyKyoot = program((m) => m.halt());

/** What a generator returns when it is abandoned, unless something in it returns first. */
const ABANDONED = Symbol("abandoned");

const generate = (generator: Generator<unknown, unknown, unknown>): AnyKyoot => {
  let abandoned = false;
  const after = (step: IteratorResult<unknown, unknown>, m: Machine) => {
    if (step.done) {
      return abandoned && step.value !== ABANDONED ? m.recover(step.value) : succeed(step.value);
    }
    m.stack.push(frame);
    return step.value;
  };
  const frame: Frame = {
    value: (value, m) => after(generator.next(value), m),
    error: (error, m) => after(generator.throw(error), m),
    // Runs the `finally` blocks it is in. Those may perform effects too.
    cancel: (m) => {
      abandoned = true;
      return after(generator.return(ABANDONED), m);
    },
  };
  return program((m) => after(generator.next(), m));
};

const isGenerator = (value: unknown): value is Generator<unknown, unknown, unknown> =>
  Object.prototype.toString.call(value) === "[object Generator]";

/** Whether a callback returned something to run, and not the answer itself. */
export const isRunnable = (body: unknown): boolean => body instanceof Program || isGenerator(body);

/** What a callback returned, as a program. */
export const toKyoot = (body: unknown): AnyKyoot =>
  body instanceof Program ? body : isGenerator(body) ? generate(body) : succeed(body);

/** Calls `f` each time the program runs, and carries on with what it returns. */
export const defer = <R>(f: () => R): Kyoot<BodyValue<R>, BodyRow<R>> =>
  program(() => toKyoot(f()));

export const gen: <A, S extends Row = never>(f: () => Generator<S, A, unknown>) => Kyoot<A, S> =
  defer as never;

/** Runs `cleanup` when the program ends, whichever way it ends. Interrupts wait for it to finish. */
export const ensuring =
  <R>(cleanup: () => R) =>
  <A, S extends Row>(k: Kyoot<A, S>): Kyoot<A, S | BodyRow<R>> =>
    within(
      k,
      cleaning(() => toKyoot(cleanup())),
    );

/** Recovers from what the program throws. `Fail.catchAll` is for what it fails with. */
export const catchDefect =
  <R>(f: (defect: unknown) => R) =>
  <A, S extends Row>(k: Kyoot<A, S>): Kyoot<A | BodyValue<R>, S | BodyRow<R>> =>
    within(k, { error: (defect) => toKyoot(f(defect)) });
