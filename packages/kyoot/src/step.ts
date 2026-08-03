import type { AnyKyoot, Kyoot } from "./model.ts";
import { openSession, type Answer as SessionAnswer, type Session, type Turn } from "./session.ts";
import type { Answer, Only, Payload, Row } from "./types.ts";

export interface Done<A> {
  readonly done: true;
  readonly value: A;
}

interface PendingAt<A, S extends Row, K extends keyof S> extends Disposable {
  readonly done: false;
  readonly key: K;
  readonly payload: Payload<S, K>;
  resume(value: Answer<S, K>): Step<A, S>;

  resumeWith(program: Kyoot<Answer<S, K>, S>): Step<A, S>;
  raise(error: unknown): Step<A, S>;
  cancel(): Step<undefined, S>;
}

export type Pending<A, S extends Row> = { [K in keyof S]: PendingAt<A, S, K> }[keyof S];

export type Step<A, S extends Row = {}> = Done<A> | Pending<A, S>;

type AnyStep = Done<unknown> | PendingHandle;

class PendingHandle implements Disposable {
  readonly done = false;
  readonly key: PropertyKey;
  readonly payload: unknown;
  private used = false;
  private readonly session: Session<any>;

  constructor(session: Session<any>, key: PropertyKey, payload: unknown) {
    this.session = session;
    this.key = key;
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

export function runSync<A, S extends Row>(k: Kyoot<A, S> & Only<S>): A {
  const s = openSession(k as AnyKyoot);
  const t = s.start();
  if (t.outcome === "done") return t.value as A;
  if (t.outcome === "suspended" || t.outcome === "preempted") {
    const key = t.key;
    s[Symbol.dispose]();
    throw new Error(`runSync encountered unhandled effect '${String(key)}'`);
  }
  throw new Error("runSync yielded unexpectedly");
}
