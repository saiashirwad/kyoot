import type { AnyKyoot, Kyoot } from "./program.ts";
import type { Row } from "./row.ts";
import { Machine, type Turn } from "./machine.ts";
import { show, stringify } from "./show.ts";
import { copyOf, fromData, toData } from "./snapshot.ts";
import { give, giveUp, toStep, type Answer, type AnyStep, type Step } from "./step.ts";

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

const sameJson = (_key: string, now: unknown, recorded: unknown) =>
  stringify(now) === stringify(recorded);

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
    // Copied now: the host holds the same payload, and may change it before it answers.
    const asked = "payload" in turn && { key: turn.key, payload: copyOf(turn.payload) };
    return toStep(machine, turn, (answer) => {
      journal.push({ ...asked, ...(toData(answer) as object) } as Entry);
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
