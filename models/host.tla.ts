// A host that keeps what it was given and what it gave, and changes it whenever it likes. The program
// has to end the same as it does after a restart, whatever the answers look like.
import { effect, Kyoot, op } from "../src/index.ts";
import * as Journal from "../src/journal.ts";

const Host = effect("host", { ask: op<any, any>() });

let shape!: "plain" | "looks like an error" | "nested look-alike" | "can't be read";
let reordered!: boolean;
let changesPayload!: boolean;
let changesAnswer!: boolean;
export const keep = () => {
  reordered = !!reordered;
};

const program = (swap: boolean, log: string[]) =>
  Kyoot.gen(function* () {
    const sent = swap ? { b: 2, a: 1 } : { a: 1, b: 2 };
    const got = yield* Host.ask(sent);
    yield* Host.ask("and?");
    return JSON.stringify([sent.a, sent.b, got instanceof Error, got]);
  }).pipe(
    Kyoot.ensuring(() => {
      log.push("closed");
    }),
  );

const answer = (): any => {
  switch (shape) {
    case "plain":
      return { n: 1 };
    case "looks like an error":
      return { "kyoot/error": { name: "X" }, fields: { n: 1 } };
    case "nested look-alike":
      return { n: 1, in: { "kyoot/error": null, fields: { n: 1 } } };
    case "can't be read":
      return {
        get n() {
          throw "unreadable";
        },
      };
  }
};

const verdict = (): string => {
  const log: string[] = [];
  const journal: Journal.Entry[] = [];
  const first: any = Journal.step(program(false, log), journal);
  const given = answer();
  let second: any;
  try {
    second = first.resume(given);
  } catch {
    first[Symbol.dispose]();
    return log.length === 1 ? "fine" : "a program that can't go on was left open";
  }
  if (changesPayload) first.payload.a = 9;
  if (changesAnswer) given.n = 9;
  const live = second.resume(0).value;
  try {
    const saved = JSON.parse(JSON.stringify(journal));
    const again: any = Journal.step(program(reordered, []), saved);
    return again.done && again.value === live ? "fine" : "a restart ended differently";
  } catch {
    return "a restart diverged";
  }
};
export const aRestartChangesNothing = () => verdict() === "fine";
