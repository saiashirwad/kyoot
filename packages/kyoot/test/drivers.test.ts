// A program can't tell which driver runs it, or which parts of it have a fiber of their own. So here
// are random programs, each run in all of these ways.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Clock, effect, Fail, Fiber, Kyoot, op, type OpsOf, type Step } from "../src/index.ts";
import * as Journal from "../src/journal.ts";
import * as Sim from "../src/sim/index.ts";
import { prng } from "../src/sim/strategy.ts";

const Host = effect("host", { ask: op<number, number, string>(), stop: op<number, never>() });

/** What the host makes of a question: mostly an answer, sometimes a failure. */
const reply = (question: number) =>
  question % 5 === 0
    ? { fail: `no ${question}`, resume: 0 }
    : { fail: undefined, resume: question * 2 };

type AnyProgram = Kyoot<any, any>;

interface Options {
  /** Done to every part of the program. */
  readonly around?: (part: AnyProgram) => AnyProgram;
  readonly cleanupThrows?: boolean;
}

/** A random program that notes what it does in `log`. */
const randomProgram = (
  random: () => number,
  log: string[],
  { around = (part) => part, cleanupThrows = true }: Options,
): AnyProgram => {
  let id = 0;
  const note = (what: string) => void log.push(what);
  const pick = (options: ReadonlyArray<() => AnyProgram>) =>
    around(options[Math.floor(random() * options.length)]!());

  const build = (depth: number, inCleanup = false): AnyProgram => {
    const n = ++id;
    const throws = () => {
      if (cleanupThrows || !inCleanup) throw `threw ${n}`;
    };
    if (depth === 0) {
      return pick([
        () => Kyoot.defer(() => (note(`did ${n}`), n)),
        () => Fail.fail(`failed ${n}`),
        () => Kyoot.defer(throws),
        () => Host.ask(n).map((answer) => (note(`${n} got ${answer}`), answer)),
        () => Host.stop(n),
      ]);
    }
    const a = build(depth - 1, inCleanup);
    const b = build(depth - 1, inCleanup);
    const cleanup = build(depth - 1, true);
    return pick([
      () => a.flatMap(() => b),
      () => a.pipe(Kyoot.ensuring(() => (note(`ensuring ${n}`), cleanup))),
      () => a.pipe(Kyoot.catchDefect((defect) => (note(`${defect} caught`), b))),
      () => a.pipe(Fail.catchAll((error) => (note(`${error} caught`), b))),
      () => Fail.run(a).flatMap((exit) => (note(`${n} ok: ${exit.ok}`), b)),
      () =>
        a.pipe(
          Fail.retry({ times: 1 }),
          Clock.sleep.handle(() => note(`again ${n}`)),
        ),
      () =>
        a.pipe(Host.ask.handle((question) => (note(`passing ${question}`), Host.ask(question)))),
      () => a.pipe(Host.ask.handle((question) => (throws(), question))),
      () => a.pipe(Host.stop.control((reason) => (note(`stopped by ${reason}`), b))),
      () =>
        Kyoot.gen(function* () {
          try {
            return yield* a;
          } catch (error) {
            note(`${error} caught in ${n}`);
          } finally {
            note(`finally ${n}`);
            yield* cleanup;
          }
        }),
    ]);
  };
  return build(1 + Math.floor(random() * 4));
};

type Asks = OpsOf<typeof Host.ask>;

/** The same program every time it is run. It ends with its exit and its log. */
const programOf = (seed: number, options: Options = {}): Kyoot<unknown, Asks> =>
  Kyoot.defer(() => {
    const log: string[] = [];
    return randomProgram(prng(seed), log, options)
      .pipe(
        Host.stop.control((reason) => `stopped by ${reason}`),
        Fail.run,
      )
      .map((exit) => ({ exit, log }));
  });

const answered = (program: Kyoot<unknown, Asks>) =>
  program.pipe(
    Host.ask.handle((question) => {
      const { fail, resume } = reply(question);
      return fail === undefined ? resume : Fail.fail(fail);
    }),
  );

/** Answers a program step by step. After each answer, `restart` may give another step to go on with. */
const drive = (step: Step<unknown, Asks>, restart = (step: Step<unknown, Asks>) => step) => {
  while (!step.done) {
    const { fail, resume } = reply(step.payload);
    step = restart(fail === undefined ? step.resume(resume) : step.fail(fail));
  }
  return step.value;
};

test("a random program does the same under every driver", () => {
  const seen = new Set<string>();
  for (let seed = 0; seed < 2_000; seed++) {
    const program = programOf(seed);
    const expected = Kyoot.runSync(answered(program));
    seen.add(JSON.stringify(expected));

    assert.deepEqual(drive(Kyoot.step(program)), expected, `step, seed ${seed}`);

    const simulated = Sim.run(answered(program), { seed }).exit;
    assert.deepEqual(simulated, { ok: true, value: expected }, `simulated, seed ${seed}`);

    let journal: Journal.Entry[] = [];
    const restarted = drive(Journal.step(program, journal), () => {
      journal = JSON.parse(JSON.stringify(journal));
      return Journal.step(program, journal);
    });
    assert.deepEqual(restarted, expected, `restarted after every answer, seed ${seed}`);
  }
  assert.ok(seen.size > 500, `only ${seen.size} different outcomes`);
});

test("a random program does the same if parts of it run in fibers that it joins right away", () => {
  let forks = 0;
  const seen = new Set<string>();
  for (let seed = 0; seed < 4_000; seed++) {
    const random = prng(~seed);
    const around = (part: AnyProgram): AnyProgram => {
      if (random() < 0.7) return part;
      forks++;
      return Fiber.fork(part).flatMap(Fiber.join);
    };
    // An error in the cleanup after a failure comes out where the failure is caught, and a fiber
    // catches its own. So then it is the join that throws, which something can catch before that.
    const cleanupThrows = false;
    const expected = Kyoot.runSync(answered(programOf(seed, { cleanupThrows })));
    seen.add(JSON.stringify(expected));
    const inFibers = answered(programOf(seed, { cleanupThrows, around }));
    const { exit } = Sim.run(inFibers as Kyoot<unknown>, { seed });
    assert.deepEqual(exit, { ok: true, value: expected }, `seed ${seed}`);
  }
  assert.ok(forks > 4_000 && seen.size > 1_000, `${forks} forks, ${seen.size} different outcomes`);
});
