import {
  enclose,
  end,
  install,
  isRunnable,
  resumeAt,
  perform,
  succeed,
  toKyoot,
  type AnyKyoot,
  type Body,
  type BodyRow,
  type BodyValue,
  type Handlers,
  type Kyoot,
} from "./program.ts";
import { FAIL, type FailRow, type Op, type Row, type Without, type WithoutFail } from "./row.ts";

declare const signature: unique symbol;

export interface OpSpec<P, A, E> {
  readonly [signature]?: readonly [payload: P, answer: A, failure: E];
}

export function op(): OpSpec<void, void, never>;
export function op<P, A = void, E = never>(): OpSpec<P, A, E>;
export function op(): OpSpec<any, any, any> {
  return {};
}

export interface Resume<A, E = never> {
  (answer: A): Kyoot<never>;
  with(program: Kyoot<A, FailRow<E>>): Kyoot<never>;
}

export type Handler<Handled extends Row, Performed extends Row, B = never> = <A, S extends Row>(
  k: Kyoot<A, S>,
) => Kyoot<A | B, Without<S, Handled> | Performed>;

export interface EffectOp<Key extends string, P, A, E = never> {
  (payload: P): Kyoot<A, Op<Key, P, A, E> | FailRow<E>>;

  readonly key: Key;

  handle<R extends Body<A, E>>(
    answer: (payload: P) => R,
  ): Handler<Op<Key, P, A, E>, WithoutFail<BodyRow<R>>>;

  /**
   * Decides whether the program goes on. If `resume` isn't used, what `f` returns is its result. That
   * includes the fibers that were forked in the program: they can end it, and they end with it.
   */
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
  handle<Given extends Answers<Ops>>(
    answers: Given & { readonly [K in Exclude<keyof Given, keyof Ops>]: never },
  ): Handler<NamedOp<Name, Ops, keyof Given>, PerformedBy<Given>>;
};

type AsOp<T> = T extends EffectOp<infer Key, infer P, infer A, infer E> ? Op<Key, P, A, E> : never;

export type OpsOf<T> = AsOp<T> extends never ? { [K in keyof T]: AsOp<T[K]> }[keyof T] : AsOp<T>;

const answering =
  (answer: (payload: any) => unknown): Handlers[string] =>
  (payload, op) => {
    const body = answer(payload);
    if (!isRunnable(body)) return resumeAt(op, succeed(body));
    return toKyoot(body)
      .pipe(install({ [FAIL]: (error) => resumeAt(op, perform(FAIL, error)) }))
      .flatMap((value) => resumeAt(op, succeed(value)));
  };

const declare = (key: string) =>
  Object.assign((payload?: unknown) => perform(key, payload), {
    key,
    handle: (answer: (payload: any) => unknown) => install({ [key]: answering(answer) }),
    control: (f: (payload: any, resume: unknown) => unknown) =>
      enclose({
        [key]: (payload, op) => {
          const resume = (value: unknown) => resumeAt(op, succeed(value));
          resume.with = (program: AnyKyoot) => resumeAt(op, program);
          const body = toKyoot(f(payload, resume));
          if (op.answers.origin === undefined) return body;
          // This runs in a fiber. If it fails, then that isn't the fiber failing, but what it ends.
          return body.pipe(install({ [FAIL]: (error) => end(op.answers, perform(FAIL, error)) }));
        },
      }),
  });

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
