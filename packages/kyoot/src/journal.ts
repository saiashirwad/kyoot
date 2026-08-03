import type { AnyKyoot, Kyoot, OnOp } from "./model.ts";
import { openSession, type Answer as SessionAnswer, type Session, type Turn } from "./session.ts";
import { show } from "./show.ts";
import { toStep, type Done } from "./step.ts";
import type { Answer, Payload, Row } from "./types.ts";

export type Entry =
  | {
      readonly key: string;
      readonly payload: unknown;
      readonly kind: "resume";
      readonly value: unknown;
    }
  | {
      readonly key: string;
      readonly payload: unknown;
      readonly kind: "raise";
      readonly error: unknown;
    }
  | { readonly key: string; readonly payload: unknown; readonly kind: "cancel" };

export interface Options {
  readonly same?: (key: string, now: unknown, recorded: unknown) => boolean;
}

export class Diverged extends Error {
  readonly index: number;
  readonly recorded: Entry;

  readonly actual:
    | { readonly key: PropertyKey; readonly payload: unknown }
    | { readonly done: true };

  constructor(index: number, recorded: Entry, actual: Diverged["actual"]) {
    const did =
      "done" in actual ? "finished" : `asked for '${String(actual.key)}' ${show(actual.payload)}`;
    super(
      `journal entry ${index}: expected the program to ask for '${recorded.key}' ${show(recorded.payload)}, but it ${did}`,
    );
    this.name = "Diverged";
    this.index = index;
    this.recorded = recorded;
    this.actual = actual;
  }
}

interface PendingAt<A, S extends Row, K extends keyof S> extends Disposable {
  readonly done: false;
  readonly key: K;
  readonly payload: Payload<S, K>;
  resume(value: Answer<S, K>): JournalStep<A, S>;
  raise(error: unknown): JournalStep<A, S>;

  cancel(): JournalStep<undefined, S>;
}

export type JournalPending<A, S extends Row> = { [K in keyof S]: PendingAt<A, S, K> }[keyof S];

export type JournalStep<A, S extends Row = {}> = Done<A> | JournalPending<A, S>;

type Same = (key: string, now: unknown, recorded: unknown) => boolean;

class RecordingSession implements Session {
  current: Turn<unknown> | undefined;
  private readonly inner: Session;
  private readonly journal: Entry[];
  private readonly same: Same;
  private replayed = false;

  constructor(inner: Session, journal: Entry[], same: Same) {
    this.inner = inner;
    this.journal = journal;
    this.same = same;
  }

  get started(): boolean {
    return this.inner.started;
  }

  get finished(): boolean {
    return this.inner.finished;
  }

  start(): Turn<unknown> {
    return this.replay();
  }

  replay(): Turn<unknown> {
    if (this.replayed) throw new Error("session already started");
    this.replayed = true;
    let t = this.inner.start();
    this.current = t;
    for (let i = 0; i < this.journal.length; i++) {
      const entry = this.journal[i]!;
      if (
        t.outcome !== "suspended" ||
        t.key !== entry.key ||
        !this.same(entry.key, t.payload, entry.payload)
      ) {
        throw new Diverged(
          i,
          entry,
          t.outcome === "done" || t.outcome === "yielded"
            ? { done: true }
            : { key: t.key, payload: t.payload },
        );
      }
      t = this.inner.turn(
        entry.kind === "resume"
          ? { kind: "resume", value: entry.value }
          : entry.kind === "raise"
            ? { kind: "raise", error: entry.error }
            : { kind: "cancel" },
      );
      this.current = t;
    }
    return t;
  }

  turn(answer: SessionAnswer): Turn<unknown> {
    if (answer.kind === "resumeWith") throw new TypeError("resumeWith can't be journaled");
    const current = this.current;
    let key: unknown;
    let payload: unknown;
    if (current?.outcome === "suspended" || current?.outcome === "preempted") {
      key = current.key;
      payload = current.payload;
    }
    if (typeof key !== "string") {
      throw new TypeError(`effect key ${String(key)} is not a string, so it can't be journaled`);
    }
    if (answer.kind === "continue") throw new TypeError("continue can't be journaled");
    const entry: Entry =
      answer.kind === "resume"
        ? { key, payload, kind: "resume", value: answer.value }
        : answer.kind === "raise"
          ? { key, payload, kind: "raise", error: answer.error }
          : { key, payload, kind: "cancel" };
    this.journal.push(entry);
    const t = this.inner.turn(answer);
    this.current = t;
    return t;
  }

  handlers(): ReadonlyArray<readonly [PropertyKey, OnOp]> {
    return this.inner.handlers();
  }

  [Symbol.dispose](): void {
    this.inner[Symbol.dispose]();
  }
}

export function step<A, S extends Row>(
  program: Kyoot<A, S>,
  journal: Entry[] = [],
  options: Options = {},
): JournalStep<A, S> {
  const same: Same =
    options.same ??
    ((_key, a, b) => {
      try {
        return JSON.stringify(a) === JSON.stringify(b);
      } catch {
        return a === b;
      }
    });
  const recording = new RecordingSession(openSession(program as AnyKyoot), journal, same);
  const current = recording.replay();
  return toStep(recording, current) as unknown as JournalStep<A, S>;
}
