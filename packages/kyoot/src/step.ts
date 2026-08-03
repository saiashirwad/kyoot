import { nameOfKey } from "./model.ts";
import type { AnyKyoot, Kyoot } from "./model.ts";
import { openSession, type Answer as SessionAnswer, type Session, type Turn } from "./session.ts";
import type { AnswerOf, AnyOp, NameOf, OnlyU, PayloadOf, Row, TokenOf } from "./types.ts";

export interface Done<A> {
  readonly done: true;
  readonly value: A;
}

interface PendingAt<A, S extends Row, O extends AnyOp> extends Disposable {
  readonly done: false;
  readonly _id: TokenOf<O>;
  readonly key: NameOf<O>;
  readonly payload: PayloadOf<O>;
  resume(value: AnswerOf<O>): Step<A, S>;

  resumeWith(program: Kyoot<AnswerOf<O>, S>): Step<A, S>;
  raise(error: unknown): Step<A, S>;
  cancel(): Step<undefined, S>;
}

export type Pending<A, S extends Row> = S extends unknown ? PendingAt<A, S, S> : never;

export type Step<A, S extends Row = never> = Done<A> | Pending<A, S>;

type AnyStep = Done<unknown> | PendingHandle;

class PendingHandle implements Disposable {
  readonly done = false;
  readonly _id: PropertyKey;
  readonly key: string;
  readonly payload: unknown;
  private used = false;
  private readonly session: Session<any>;

  constructor(session: Session<any>, token: PropertyKey, payload: unknown) {
    this.session = session;
    this._id = token;
    this.key = nameOfKey(token);
    this.payload = payload;
  }

  resume(value: unknown): AnyStep {
    return this.answer({ kind: "resume", value });
  }

  resumeWith(program: AnyKyoot): AnyStep {
    return this.answer({ kind: "resumeWith", program });
  }

  raise(error: unknown): AnyStep {
    return this.answer({ kind: "raise", error });
  }

  cancel(): AnyStep {
    return this.answer({ kind: "cancel" });
  }

  [Symbol.dispose](): void {
    if (this.used) return;
    this.used = true;
    this.session[Symbol.dispose]();
  }

  private answer(answer: SessionAnswer): AnyStep {
    if (this.used) throw new Error("step already used");
    this.used = true;
    return toStep(this.session, this.session.turn(answer));
  }
}

export function toStep(session: Session<any>, turn: Turn<any>): AnyStep {
  switch (turn.outcome) {
    case "done":
      return { done: true, value: turn.value };
    case "suspended":
      return new PendingHandle(session, turn.key, turn.payload);
    case "preempted":
      throw new Error("step session preempted unexpectedly");
    case "yielded":
      throw new Error("step session yielded unexpectedly");
  }
}

export function step<A, S extends Row>(k: Kyoot<A, S>): Step<A, S> {
  const s = openSession(k as AnyKyoot);
  return toStep(s, s.start()) as Step<A, S>;
}

export function runSync<A, S extends Row>(k: Kyoot<A, S> & OnlyU<S>): A {
  const s = openSession(k as AnyKyoot);
  const t = s.start();
  if (t.outcome === "done") return t.value as A;
  if (t.outcome === "suspended" || t.outcome === "preempted") {
    const display = nameOfKey(t.key);
    s[Symbol.dispose]();
    throw new Error(`runSync encountered unhandled effect '${display}'`);
  }
  throw new Error("runSync yielded unexpectedly");
}
