import {
  nameOfKey,
  registeredName,
  type AnswerOf,
  type AnyKyoot,
  type AnyOp,
  type Kyoot,
  type NameOf,
  type OnOp,
  type PayloadOf,
  type Row,
  type TokenOf,
} from "./core.ts";
import { openSession, type Answer as SessionAnswer, type Session, type Turn } from "./session.ts";
import { show, stringify } from "./show.ts";
import { toStep, type Done } from "./step.ts";

/**
 * Entries are keyed by display name (via the token registry at record time).
 * Two effects sharing a display name are indistinguishable to the journal;
 * the `same` payload check is the guard against replaying into the wrong one.
 *
 * Arrays and plain objects are copied on the way in and out, so changing a payload or an answer
 * afterwards can't rewrite what was recorded. Errors in answers are stored as data, so they survive
 * JSON: a replayed one keeps its name, message, stack, cause and fields, but not its class.
 */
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

type Swap = (value: object, walk: (value: unknown) => unknown) => unknown;

const isPlain = (value: object) => {
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
};

/** Copies arrays and plain objects. Anything else stays the same object unless `swap` replaces it. */
const copy = (value: unknown, swap: Swap = (v) => v): unknown => {
  const seen = new Map<unknown, unknown>();
  const walk = (v: unknown): unknown => {
    if (typeof v !== "object" || v === null) return v;
    if (seen.has(v)) return seen.get(v);
    seen.set(v, "[Circular]");
    const swapped = swap(v, walk);
    if (swapped !== v || !(Array.isArray(v) || isPlain(v))) {
      seen.set(v, swapped);
      return swapped;
    }
    const out: any = Array.isArray(v) ? [...v] : { ...v };
    seen.set(v, out);
    for (const key of Object.keys(out)) out[key] = walk(out[key]);
    return out;
  };
  return walk(value);
};

const ERROR = "kyoot/error";

/** An Error as data. `fields` are the properties JSON.stringify would show, `ERROR` the rest. */
interface ErrorData {
  readonly [ERROR]: object;
  readonly fields: object;
}

const isErrorData = (value: object): value is ErrorData => ERROR in value && "fields" in value;

const storable = (value: unknown) => {
  try {
    JSON.stringify(value);
    return true;
  } catch {
    return false;
  }
};

const errorToData: Swap = (value, walk) => {
  if (!(value instanceof Error)) return value;
  const error = value as Error & { readonly [key: string]: unknown };
  // One field JSON can't hold, such as a socket, must not make the whole journal unsaveable.
  const keep = (entries: ReadonlyArray<readonly [string, unknown]>) =>
    Object.fromEntries(
      entries.map(([key, v]) => [key, walk(v)] as const).filter(([, v]) => storable(v)),
    );
  const fields = Object.entries(
    Object(typeof error.toJSON === "function" ? error.toJSON() : error) as object,
  );
  const hidden = ["name", "message", "stack", "cause", "errors"].filter(
    (key) => key in error && !fields.some(([field]) => field === key),
  );
  return { [ERROR]: keep(hidden.map((key) => [key, error[key]])), fields: keep(fields) };
};

const dataToError: Swap = (value, walk) => {
  if (!isErrorData(value)) return value;
  const error = new Error();
  delete error.stack;
  const define = (from: object, enumerable: boolean) => {
    for (const [key, v] of Object.entries(from)) {
      const property = { value: walk(v), enumerable, writable: true, configurable: true };
      Object.defineProperty(error, key, property);
    }
  };
  define(value.fields, true);
  define(value[ERROR], false);
  return error;
};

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
      "done" in actual
        ? "finished"
        : `asked for '${nameOfKey(actual.key)}' ${show(actual.payload)}`;
    super(
      `journal entry ${index}: expected the program to ask for '${recorded.key}' ${show(recorded.payload)}, but it ${did}`,
    );
    this.name = "Diverged";
    this.index = index;
    this.recorded = recorded;
    this.actual = actual;
  }
}

interface PendingAt<A, S extends Row, O extends AnyOp> extends Disposable {
  readonly done: false;
  readonly _id: TokenOf<O>;
  readonly key: NameOf<O>;
  readonly payload: PayloadOf<O>;
  resume(value: AnswerOf<O>): JournalStep<A, S>;
  raise(error: unknown): JournalStep<A, S>;

  cancel(): JournalStep<undefined, S>;
}

export type JournalPending<A, S extends Row> = S extends unknown ? PendingAt<A, S, S> : never;

export type JournalStep<A, S extends Row = never> = Done<A> | JournalPending<A, S>;

type Same = (key: string, now: unknown, recorded: unknown) => boolean;

class RecordingSession implements Session {
  private current: Turn<unknown> | undefined;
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
    try {
      for (let i = 0; i < this.journal.length; i++) {
        const entry = this.journal[i]!;
        if (
          t.outcome !== "suspended" ||
          (typeof t.key === "string" ? t.key : registeredName(t.key)) !== entry.key ||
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
            ? { kind: "resume", value: copy(entry.value, dataToError) }
            : entry.kind === "raise"
              ? { kind: "raise", error: copy(entry.error, dataToError) }
              : { kind: "cancel" },
        );
      }
    } catch (error) {
      // The caller never gets this session, so nobody else can run the program's cleanup.
      try {
        this.inner[Symbol.dispose]();
      } catch (cleanup) {
        if (error instanceof Error) error.cause ??= cleanup;
      }
      throw error;
    }
    return this.pause(t);
  }

  private pause(t: Turn<unknown>): Turn<unknown> {
    // Copied now: the host holds the same payload and may change it before it answers.
    this.current = "payload" in t ? { ...t, payload: copy(t.payload) } : t;
    return t;
  }

  turn(answer: SessionAnswer): Turn<unknown> {
    if (answer.kind === "resumeWith") throw new TypeError("resumeWith can't be journaled");
    const current = this.current;
    let key: PropertyKey | undefined;
    let payload: unknown;
    if (current?.outcome === "suspended" || current?.outcome === "preempted") {
      key = current.key;
      payload = current.payload;
    }
    const name =
      key === undefined ? undefined : typeof key === "string" ? key : registeredName(key);
    if (name === undefined) {
      throw new TypeError(
        `effect '${key === undefined ? "" : nameOfKey(key)}' has no registered name, so it can't be journaled`,
      );
    }
    if (answer.kind === "continue") throw new TypeError("continue can't be journaled");
    const entry: Entry =
      answer.kind === "resume"
        ? { key: name, payload, kind: "resume", value: copy(answer.value, errorToData) }
        : answer.kind === "raise"
          ? { key: name, payload, kind: "raise", error: copy(answer.error, errorToData) }
          : { key: name, payload, kind: "cancel" };
    this.journal.push(entry);
    return this.pause(this.inner.turn(answer));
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
        return stringify(a) === stringify(b);
      } catch {
        return a === b;
      }
    });
  const recording = new RecordingSession(openSession(program as AnyKyoot), journal, same);
  const current = recording.replay();
  return toStep(recording, current) as unknown as JournalStep<A, S>;
}
