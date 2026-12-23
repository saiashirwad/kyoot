import type { AnyKyoot, Kyoot } from "./program.ts";
import type { Row } from "./row.ts";
import { Machine, type Turn } from "./machine.ts";
import { show, stringify } from "./show.ts";
import { copyOf, fromData, toData } from "./snapshot.ts";
import { give, giveUp, toStep, type Answer, type AnyStep, type Step } from "./step.ts";

/**
 * What a program asked for, and the answer it got.
 *
 * Arrays and plain objects are copied on the way in and out. The program, its host and the journal
 * each have their own, so changing a payload or an answer afterwards has no effect on the others.
 * Errors in answers are stored as data, so they survive JSON: a replayed one keeps its name, message,
 * stack, cause and fields, but not its class.
 */
export type Entry = Answer & { readonly key: string; readonly payload: unknown };

export interface Options {
  /** Whether a program that asks for `now` asks for the same thing as the one that was recorded. */
  readonly same?: (key: string, now: unknown, recorded: unknown) => boolean;
}

/** The program did something else than it did when the journal was written. */
export class Diverged extends Error {
  override readonly name = "Diverged";
  readonly index: number;

  constructor(index: number, recorded: Entry, turn: Turn) {
    const did =
      "key" in turn ? `asked for ${ask(turn)}` : turn.outcome === "done" ? "ended" : "threw";
    super(`journal entry ${index} answers ${ask(recorded)}, but the program ${did}`);
    this.index = index;
    if (turn.outcome === "threw") this.cause = turn.error;
  }
}

const ask = ({ key, payload }: { readonly key: string; readonly payload: unknown }) =>
  payload === undefined ? `'${key}'` : `'${key}' ${show(payload)}`;

/** Compares as JSON does, except that the order of the keys in an object doesn't matter. */
const sameJson = (_key: string, now: unknown, recorded: unknown) =>
  canonical(now) === canonical(recorded);

const canonical = (value: unknown): string | undefined => {
  const json = stringify(value);
  return json === undefined ? undefined : JSON.stringify(JSON.parse(json), sortKeys);
};

const sortKeys = (_key: string, value: unknown) =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
    : value;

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
  /** If something can't be copied, then it can't go on, and nobody is left who can close it. */
  const orClose = <T>(copy: () => T): T => {
    try {
      return copy();
    } catch (error) {
      return giveUp(machine, error);
    }
  };
  const next = (turn: Turn): AnyStep => {
    if (!("payload" in turn)) return toStep(machine, turn, next as never);
    const { key } = turn;
    const [payload, shown] = orClose(() => [copyOf(turn.payload), copyOf(turn.payload)]);
    return toStep(machine, { ...turn, payload: shown }, (answer) => {
      const [entry, given] = orClose(() => [toData(answer) as object, copyOf(answer) as Answer]);
      journal.push({ key, payload, ...entry } as Entry);
      return next(give(machine, given));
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
      const asksTheSame =
        "key" in turn && turn.key === entry.key && same(entry.key, turn.payload, entry.payload);
      if (!asksTheSame) throw new Diverged(index, entry, turn);
      turn = give(machine, fromData(entry) as Entry);
    }
    return turn;
  } catch (error) {
    // The caller never gets to see this program, so nobody else can close it.
    return giveUp(machine, error);
  }
};
