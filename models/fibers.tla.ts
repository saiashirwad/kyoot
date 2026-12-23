// Drives the REAL src/sim/scheduler.ts + machine.ts through every schedule of a few programs.
import { Clock, effect, Fail, Fiber, Kyoot, op } from "../src/index.ts";
import { run } from "../src/sim/scheduler.ts";
import { replay } from "../src/sim/strategy.ts";

const Ask = effect("ask", { stop: op<string, never>(), log: op<string>() });
type Name =
  | "joinInterruptedVsControl"
  | "stoppedThenInterrupted"
  | "race"
  | "allFails"
  | "timeout"
  | "controlEnds"
  | "cleanupInterrupt"
  | "nested";

const MAX = 20;
let program!: Name;
let schedule: number[] = [];

const build = (name: Name, log: string[]): Kyoot<unknown, any> => {
  const say = (s: string) =>
    Kyoot.defer(() => {
      log.push(s);
    });
  const tidy = (s: string) =>
    Kyoot.ensuring(() => {
      log.push(s);
    });
  const slow = (s: string) => Clock.sleep(5).pipe(tidy(s));
  const halts = Kyoot.gen(function* () {
    const gone = yield* Fiber.fork(Clock.sleep(1));
    yield* Fiber.interrupt(gone);
    yield* Kyoot.gen(function* () {
      yield* Fiber.fork(Ask.stop("ended"));
      yield* Fiber.join(gone); // `gone` was interrupted, so this stops the fiber
    }).pipe(Ask.stop.control((r) => r));
    log.push("after");
    yield* Clock.sleep(1000);
    log.push("much later");
  });
  switch (name) {
    case "joinInterruptedVsControl":
      return halts;
    case "stoppedThenInterrupted":
      return Kyoot.gen(function* () {
        const f = yield* Fiber.fork(halts);
        yield* Clock.sleep(1);
        yield* Fiber.interrupt(f);
        return yield* Clock.now();
      });
    case "race":
      return Fiber.race([slow("x"), Kyoot.succeed(1).pipe(tidy("y"))]);
    case "allFails":
      return Fail.run(Fiber.all([slow("x"), Fail.fail("no").pipe(tidy("y"))]));
    case "timeout":
      return Fail.run(Fiber.timeout(3, slow("x")));
    case "controlEnds":
      return Kyoot.gen(function* () {
        yield* Fiber.fork(slow("x"));
        yield* Fiber.fork(Ask.stop("ended").pipe(tidy("y")));
        yield* Clock.sleep(9);
      }).pipe(
        tidy("z"),
        Ask.stop.control((r) => r),
      );
    case "cleanupInterrupt":
      return Kyoot.gen(function* () {
        const f = yield* Fiber.fork(
          Kyoot.succeed(1).pipe(Kyoot.ensuring(() => Clock.sleep(2).flatMap(() => say("x")))),
        );
        yield* Fiber.interrupt(f);
        log.push("y");
      });
    case "nested":
      return Kyoot.gen(function* () {
        const f = yield* Fiber.fork(
          Kyoot.gen(function* () {
            yield* Fiber.fork(slow("x"));
            yield* Clock.sleep(9);
          }).pipe(tidy("y")),
        );
        yield* Fiber.yieldNow();
        yield* Fiber.interrupt(f);
        log.push("z");
      });
  }
};
const go = () => {
  const log: string[] = [];
  const r = run(build(program, log) as Kyoot<unknown>, {
    seed: 0,
    maxSteps: 200,
    strategy: replay(schedule),
  });
  return { log, r };
};

/** The scheduler gives the turn to a runnable fiber. */
export const turn = (id: 0 | 1 | 2 | 3) => {
  if (schedule.length >= MAX) return;
  const next = [...schedule, id];
  const r = run(build(program, []) as Kyoot<unknown>, {
    seed: 0,
    maxSteps: 200,
    strategy: replay(next),
  });
  if (r.schedule[schedule.length] !== id) return; // not runnable, or already over
  schedule = next;
};

/** fiber/stop: "Ends the fiber that performs it, as interrupted." So nothing after it runs. */
const aStoppedFiberRunsNothingMore = () => {
  if (program !== "joinInterruptedVsControl") return true;
  const { log, r } = go();
  return r.exit.ok || !log.includes("after");
};
/** An interrupt at t=1 of a fiber with no cleanup takes no time. */
const interruptIsPrompt = () => {
  if (program !== "stoppedThenInterrupted") return true;
  const { exit } = go().r;
  return exit.ok && exit.value === 1;
};
const neverStuck = () => {
  const { exit } = go().r;
  return (
    exit.ok ||
    (exit.cause._tag !== "Deadlock" &&
      exit.cause._tag !== "StepLimit" &&
      exit.cause._tag !== "Defect")
  );
};
/** Every fiber that was forked has ended by the time main has, and main ends last. */
const noFiberOutlivesMain = () => {
  const { trace } = go().r;
  const forks = trace.filter((e) => e.what.startsWith("fork ")).length;
  const dones = trace.filter((e) => e.what.startsWith("done: ")).length;
  return dones === forks + 1 && trace[trace.length - 1]!.fiber === "main";
};
const cleanupRunsAtMostOnce = () => {
  const { log } = go();
  return new Set(log).size === log.length;
};
const interruptWaitsForCleanup = () => {
  const { log } = go();
  if (program === "cleanupInterrupt") return !log.includes("x") || log.join() === "x,y";
  if (program === "nested")
    return log[log.length - 1] === "z" && (!log.includes("x") || log.includes("y"));
  return true;
};

const verdict = (): string => {
  if (!aStoppedFiberRunsNothingMore()) return "aStoppedFiberRunsNothingMore";
  if (!interruptIsPrompt()) return "interruptIsPrompt";
  if (!neverStuck()) return "neverStuck";
  if (!noFiberOutlivesMain()) return "noFiberOutlivesMain";
  if (!cleanupRunsAtMostOnce()) return "cleanupRunsAtMostOnce";
  if (!interruptWaitsForCleanup()) return "interruptWaitsForCleanup";
  return "fine";
};
export const allRulesHold = () => verdict() === "fine";
