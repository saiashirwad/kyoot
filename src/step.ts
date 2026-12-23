import { perform, raise, succeed, type AnyKyoot, type Kyoot } from "./program.ts";
import { FAIL, type Only, type Op, type Row } from "./row.ts";
import { Machine, type Turn } from "./machine.ts";

export interface Done<A> {
  readonly done: true;
  readonly value: A;
}

interface PendingAt<A, S extends Row, Key, P, Answer, E> extends Disposable {
  readonly done: false;
  readonly key: Key;
  readonly payload: P;
  resume(answer: Answer): Step<A, S>;
  fail(error: E): Step<A, S>;
  raise(error: unknown): Step<A, S>;
  cancel(): Step<undefined, S>;
}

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

export const toStep = (
  machine: Machine,
  turn: Turn,
  answer: (answer: Answer) => AnyStep,
): AnyStep => {
  if (turn.outcome === "done") return { done: true, value: turn.value };
  if (turn.outcome === "threw") throw turn.error;
  const { key, payload } = turn;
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

export const giveUp = (machine: Machine, error: unknown): never => {
  try {
    machine[Symbol.dispose]();
  } catch (cleanup) {
    if (error instanceof Error) error.cause ??= cleanup;
  }
  throw error;
};

export function step<A, S extends Row>(program: Kyoot<A, S>): Step<A, S> {
  const machine = new Machine(program as AnyKyoot);
  const next = (turn: Turn): AnyStep =>
    toStep(machine, turn, (answer) => next(give(machine, answer)));
  return next(machine.go()) as Step<A, S>;
}

export function runSync<A, S extends Row>(program: Kyoot<A, S> & Only<S>): A {
  const machine = new Machine<A>(program);
  const turn = machine.go();
  if (turn.outcome === "done") return turn.value;
  if (turn.outcome === "threw") throw turn.error;
  return giveUp(machine, new Error(`runSync encountered unhandled effect '${turn.key}'`));
}
