import type { AnyKyoot, Kyoot } from "./model.ts";
import { guarded } from "./sim/guard.ts";
import { type Done, step as start } from "./step.ts";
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
  readonly guard?: boolean;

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

const show = (payload: unknown): string => {
  try {
    return JSON.stringify(payload) ?? String(payload);
  } catch {
    return String(payload);
  }
};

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

interface AnyPending extends Disposable {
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

class Journaled implements Disposable {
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

  [Symbol.dispose](): void {
    const inner = this.inner;
    if (inner === undefined) return;
    this.inner = undefined;
    inner[Symbol.dispose]();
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
