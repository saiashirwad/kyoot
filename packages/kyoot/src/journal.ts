import type { AnyKyoot, Kyoot, Row } from "./core.ts";
import { Machine, type Turn } from "./machine.ts";
import { show, stringify } from "./show.ts";
import { give, pending, type Answer, type AnyStep, type Step } from "./step.ts";

/**
 * What a program asked for, and the answer it got.
 *
 * Arrays and plain objects are copied on the way in and out, so changing a payload or an answer
 * afterwards can't rewrite what was recorded. Errors in answers are stored as data, so they survive
 * JSON: a replayed one keeps its name, message, stack, cause and fields, but not its class.
 */
export type Entry = Answer & { readonly key: string; readonly payload: unknown };

export interface Options {
  /** Whether a program that asks for `now` asks for the same thing as the one that was recorded. */
  readonly same?: (key: string, now: unknown, recorded: unknown) => boolean;
}

/** The program asked for something else than it did when the journal was written. */
export class Diverged extends Error {
  readonly index: number;
  readonly recorded: Entry;
  readonly actual: { readonly key: string; readonly payload: unknown } | { readonly done: true };

  constructor(index: number, recorded: Entry, actual: Diverged["actual"]) {
    const did = "done" in actual ? "finished" : `asked for '${actual.key}' ${show(actual.payload)}`;
    super(
      `journal entry ${index}: expected the program to ask for '${recorded.key}' ${show(recorded.payload)}, but it ${did}`,
    );
    this.name = "Diverged";
    this.index = index;
    this.recorded = recorded;
    this.actual = actual;
  }
}

const sameJson = (_key: string, now: unknown, recorded: unknown) => {
  try {
    return stringify(now) === stringify(recorded);
  } catch {
    return now === recorded;
  }
};

/**
 * Like `Kyoot.step`, but adds every answer to `journal`. A program that is started with a journal
 * gets the answers in it first, and so ends up where the last one stopped.
 */
export function step<A, S extends Row>(
  program: Kyoot<A, S>,
  journal: Entry[] = [],
  { same = sameJson }: Options = {},
): Step<A, S> {
  const machine = new Machine(program as AnyKyoot);
  const next = (turn: Turn): AnyStep => {
    if (turn.outcome === "done") return { done: true, value: turn.value };
    // Copied now: the host holds the same payload, and may change it before it answers.
    const asked = { key: turn.key, payload: copy(turn.payload) };
    return pending(machine, turn, (answer) => {
      journal.push({ ...asked, ...(copy(answer, errorToData) as Answer) });
      return next(give(machine, answer));
    });
  };
  return next(replay(machine, journal, same)) as Step<A, S>;
}

const replay = (
  machine: Machine,
  journal: ReadonlyArray<Entry>,
  same: NonNullable<Options["same"]>,
): Turn => {
  try {
    let turn = machine.go();
    for (const [index, entry] of journal.entries()) {
      if (turn.outcome === "done") throw new Diverged(index, entry, { done: true });
      const { key, payload } = turn;
      if (key !== entry.key || !same(key, payload, entry.payload)) {
        throw new Diverged(index, entry, { key, payload });
      }
      turn = give(machine, copy(entry, dataToError) as Entry);
    }
    return turn;
  } catch (error) {
    // The caller never gets to see this program, so nobody else can run its cleanup.
    try {
      machine[Symbol.dispose]();
    } catch (cleanup) {
      if (error instanceof Error) error.cause ??= cleanup;
    }
    throw error;
  }
};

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
