import {
  FAIL,
  perform,
  raise,
  succeed,
  type AnyKyoot,
  type Kyoot,
  type Only,
  type Op,
  type Row,
} from "./core.ts";
import { Machine, type Turn } from "./machine.ts";

export interface Done<A> {
  readonly done: true;
  readonly value: A;
}

interface PendingAt<A, S extends Row, Key, P, Answer, E> extends Disposable {
  readonly done: false;
  readonly key: Key;
  readonly payload: P;
  /** Answers the op. */
  resume(answer: Answer): Step<A, S>;
  /** Fails the op, in a way it declares. */
  fail(error: E): Step<A, S>;
  /** Throws at the op, like a bug in its handler would. */
  raise(error: unknown): Step<A, S>;
  /** Abandons the program. Its cleanup may still ask for things. */
  cancel(): Step<undefined, S>;
}

/** A program waiting for someone to answer one of the ops in its row. Checking `key` tells which. */
export type Pending<A, S extends Row, Asked extends Row = S> =
  Asked extends Op<infer Key, infer P, infer Answer, infer E>
    ? PendingAt<A, S, Key, P, Answer, E>
    : never;

export type Step<A, S extends Row = never> = Done<A> | Pending<A, S>;

export type AnyStep = Done<unknown> | PendingAt<unknown, any, string, unknown, unknown, unknown>;

export type Answer =
  | { readonly kind: "resume"; readonly value: unknown }
  | { readonly kind: "fail"; readonly error: unknown }
  | { readonly kind: "raise"; readonly error: unknown }
  | { readonly kind: "cancel" };

/** Answers the op a machine is suspended at. */
export const give = (machine: Machine, answer: Answer): Turn => {
  switch (answer.kind) {
    case "resume":
      return machine.resume(succeed(answer.value));
    case "fail":
      return machine.resume(perform(FAIL, answer.error));
    case "raise":
      return machine.resume(raise(answer.error));
    case "cancel":
      return machine.cancel();
  }
};

/** An op that a machine is suspended at, for a host to answer once. */
export const pending = (
  machine: Machine,
  { key, payload }: Exclude<Turn, { readonly outcome: "done" }>,
  answer: (answer: Answer) => AnyStep,
): AnyStep => {
  let used = false;
  const once = (a: Answer): any => {
    if (used) throw new Error("step already used");
    used = true;
    return answer(a);
  };
  return {
    done: false,
    key,
    payload,
    resume: (value) => once({ kind: "resume", value }),
    fail: (error) => once({ kind: "fail", error }),
    raise: (error) => once({ kind: "raise", error }),
    cancel: () => once({ kind: "cancel" }),
    [Symbol.dispose]: () => {
      if (used) return;
      used = true;
      machine[Symbol.dispose]();
    },
  };
};

/** Runs a program up to the first op it leaves unhandled, for the caller to answer. */
export function step<A, S extends Row>(program: Kyoot<A, S>): Step<A, S> {
  const machine = new Machine(program as AnyKyoot);
  const next = (turn: Turn): AnyStep =>
    turn.outcome === "done"
      ? { done: true, value: turn.value }
      : pending(machine, turn, (answer) => next(give(machine, answer)));
  return next(machine.go()) as Step<A, S>;
}

/** Runs a program that has all its effects handled. */
export function runSync<A, S extends Row>(program: Kyoot<A, S> & Only<S>): A {
  const machine = new Machine<A>(program);
  const turn = machine.go();
  if (turn.outcome === "done") return turn.value;
  const error = new Error(`runSync encountered unhandled effect '${turn.key}'`);
  try {
    machine[Symbol.dispose]();
  } catch (cause) {
    error.cause = cause;
  }
  throw error;
}
