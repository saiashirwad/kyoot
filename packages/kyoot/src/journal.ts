// A journal makes a paused step survive a restart. Each answer the host gives is appended to the
// journal; `step(program, journal)` re-runs the program from the start, answers the effects it
// reaches from the journal, and returns the step paused where the journal ends. The program does no
// IO itself, so re-running it only rebuilds where it was.
//
// Replay needs the program to ask the same questions in the same order each run. Handlers inside the
// program run again on replay, so anything that touches the outside world must be left for the host
// to answer. Each run is guarded like Sim: Date.now(), Math.random() and friends throw.

import type { AnyKyoot, Kyoot } from "./model.ts";
import { guarded } from "./sim/guard.ts";
import { type Done, step as start } from "./step.ts";
import type { Answer, Payload, Row } from "./types.ts";

/** One answer the host gave: the effect it answered, and how. */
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
  /** Make Date.now(), Math.random(), timers and the like throw while the program runs. Default true. */
  readonly guard?: boolean;
  /** Whether a payload on replay matches the recorded one. Default: equal as JSON. */
  readonly same?: (key: string, now: unknown, recorded: unknown) => boolean;
}

/** The program asked for something other than what the journal recorded, at entry `index`. */
export class Diverged extends Error {
  readonly index: number;
  readonly recorded: Entry;
  /** What the program did instead: asked for another effect or payload, or finished. */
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

const show = (payload: unknown): string => {
  try {
    return JSON.stringify(payload) ?? String(payload);
  } catch {
    return String(payload);
  }
};

interface PendingAt<A, S extends Row, K extends keyof S> {
  readonly done: false;
  readonly key: K;
  readonly payload: Payload<S, K>;
  resume(value: Answer<S, K>): JournalStep<A, S>;
  raise(error: unknown): JournalStep<A, S>;
  /** Cancels the program: runs its cleanup, and records that it was cancelled. */
  cancel(): JournalStep<undefined, S>;
}

export type JournalPending<A, S extends Row> = { [K in keyof S]: PendingAt<A, S, K> }[keyof S];

export type JournalStep<A, S extends Row = {}> = Done<A> | JournalPending<A, S>;

interface AnyPending {
  readonly done: false;
  readonly key: PropertyKey;
  readonly payload: unknown;
  resume(value: unknown): AnyStep;
  raise(error: unknown): AnyStep;
  cancel(): AnyStep;
}

type AnyStep = Done<unknown> | AnyPending;

type Run = <T>(f: () => T) => T;

const sameJson = (_key: string, a: unknown, b: unknown): boolean => {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return a === b;
  }
};

const apply = (s: AnyPending, entry: Entry): AnyStep => {
  switch (entry.kind) {
    case "resume":
      return s.resume(entry.value);
    case "raise":
      return s.raise(entry.error);
    case "cancel":
      return s.cancel();
  }
};

class Journaled {
  readonly done = false;
  readonly key: PropertyKey;
  readonly payload: unknown;
  private inner: AnyPending | undefined;
  private readonly journal: Entry[];
  private readonly run: Run;

  constructor(inner: AnyPending, journal: Entry[], run: Run) {
    this.inner = inner;
    this.journal = journal;
    this.run = run;
    this.key = inner.key;
    this.payload = inner.payload;
  }

  resume(value: unknown): AnyStep {
    return this.answer({ kind: "resume", value });
  }

  raise(error: unknown): AnyStep {
    return this.answer({ kind: "raise", error });
  }

  cancel(): AnyStep {
    return this.answer({ kind: "cancel" });
  }

  private answer(
    how:
      | { kind: "resume"; value: unknown }
      | { kind: "raise"; error: unknown }
      | { kind: "cancel" },
  ) {
    const inner = this.inner;
    if (inner === undefined) throw new Error("step already used");
    if (typeof this.key !== "string") {
      throw new TypeError(
        `effect key ${String(this.key)} is not a string, so it can't be journaled`,
      );
    }
    this.inner = undefined;
    const entry = { key: this.key, payload: this.payload, ...how } as Entry;
    // Recorded before the program runs on, so a restore replays whatever this answer leads to.
    this.journal.push(entry);
    return wrap(
      this.run(() => apply(inner, entry)),
      this.journal,
      this.run,
    );
  }
}

const wrap = (s: AnyStep, journal: Entry[], run: Run): AnyStep =>
  s.done ? s : new Journaled(s, journal, run);

/**
 * Steps through `program`, appending each answer to `journal`. A journal that already has entries
 * is replayed first, so this both starts a program (empty journal) and restores one.
 * Throws `Diverged` if the program no longer asks what the journal recorded.
 */
export function step<A, S extends Row>(
  program: Kyoot<A, S>,
  journal: Entry[] = [],
  options: Options = {},
): JournalStep<A, S> {
  const same = options.same ?? sameJson;
  const run: Run = options.guard === false ? (f) => f() : (f) => guarded(f, "a journaled step");
  return run(() => {
    let s = start(program as AnyKyoot) as AnyStep;
    for (let i = 0; i < journal.length; i++) {
      const entry = journal[i]!;
      if (s.done || s.key !== entry.key || !same(entry.key, s.payload, entry.payload)) {
        throw new Diverged(i, entry, s.done ? { done: true } : s);
      }
      s = apply(s, entry);
    }
    return wrap(s, journal, run);
  }) as never;
}
