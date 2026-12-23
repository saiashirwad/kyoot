// A host answers, crashes and restarts, against the REAL src/journal.ts.
import { effect, Fail, Kyoot, op } from "../src/index.ts";
import * as Journal from "../src/journal.ts";

const Host = effect("host", { ask: op<string, string, string>(), tidy: op<string>() });
const make = (log: string[]) =>
  Kyoot.gen(function* () {
    let got = "";
    try {
      got += yield* Host.ask("one").pipe(Fail.catchAll((e) => `failed ${e}`));
      got += yield* Host.ask(`two after ${got}`).pipe(
        Kyoot.catchDefect((e) => `caught ${(e as Error).message}`),
      );
      return got;
    } finally {
      log.push("cleanup");
      yield* Host.tidy(got);
    }
  }).pipe(Fail.run);

let saved = "[]"; // what is on disk
let seen = ""; // what the live run showed after its last answer
let answers = 0;

const view = (f: () => any) => {
  try {
    const s = f();
    return JSON.stringify(s.done ? ["done", s.value] : ["asks", s.key, s.payload]);
  } catch (e) {
    return `threw ${(e as Error).name} ${(e as Error).message}`;
  }
};
export const answer = (kind: "resume" | "fail" | "raise" | "cancel") => {
  if (answers >= 5) return;
  const journal = JSON.parse(saved) as Journal.Entry[];
  let step: any;
  try {
    step = Journal.step(make([]) as any, journal);
  } catch {
    return;
  }
  if (step.done) return;
  const live = view(() =>
    kind === "resume"
      ? step.resume("a")
      : kind === "fail"
        ? step.fail("no")
        : kind === "raise"
          ? step.raise({ message: "boom" })
          : step.cancel(),
  );
  seen = live;
  saved = JSON.stringify(journal);
  answers++;
};
export const restartEndsUpInTheSamePlace = () =>
  answers === 0 || view(() => Journal.step(make([]) as any, JSON.parse(saved))) === seen;
export const everyAnswerIsJournaled = () => JSON.parse(saved).length === answers;
export const cleanupStartsOnce = () => {
  const log: string[] = [];
  view(() => Journal.step(make(log) as any, JSON.parse(saved)));
  return log.length <= 1;
};
