// Two fibers in a control, and main, each doing one of several things. Real scheduler and machine.
import { Clock, effect, Fail, Fiber, Kyoot, op } from "../src/index.ts";
import { run } from "../src/sim/scheduler.ts";
import { replay } from "../src/sim/strategy.ts";

const Ask = effect("ask", { stop: op<string, never>() });
type Child =
  | "value"
  | "throws"
  | "fails"
  | "controlEnds"
  | "sleeps"
  | "slowCleanup"
  | "interruptsSibling";
type Main = "joinsA" | "waitsForB" | "interruptsA" | "sleeps" | "fails" | "interruptsSelf";
// Only some of each, or there are too many schedules to get through.
let a!: "controlEnds" | "slowCleanup" | "interruptsSibling";
let b!: "controlEnds" | "sleeps";
let main!: Extract<Main, "joinsA" | "interruptsSelf">;
let schedule: number[] = [];
const MAX = 40;

const build = (log: string[], me: { self: any }): Kyoot<unknown, any> =>
  Kyoot.gen(function* () {
    const fibers: any[] = [];
    const child = (kind: Child, me: number): Kyoot<unknown, any> => {
      const tidy = Kyoot.ensuring(() => {
        log.push(`tidy ${me}`);
      });
      switch (kind) {
        case "value":
          return Kyoot.succeed(me).pipe(tidy);
        case "throws":
          return Kyoot.defer((): never => {
            throw "bug";
          }).pipe(tidy);
        case "fails":
          return Fail.fail("no").pipe(tidy);
        case "controlEnds":
          return Ask.stop("ended").pipe(tidy);
        case "sleeps":
          return Clock.sleep(5).pipe(tidy);
        case "slowCleanup":
          return Kyoot.succeed(me).pipe(
            Kyoot.ensuring(() =>
              Clock.sleep(2).map(() => {
                log.push(`tidy ${me}`);
              }),
            ),
          );
        case "interruptsSibling":
          return Kyoot.defer(() =>
            fibers[1 - me] ? Fiber.interrupt(fibers[1 - me]) : Kyoot.succeed(undefined),
          ).pipe(tidy);
      }
    };
    yield* Kyoot.gen(function* () {
      fibers.push(yield* Fiber.fork(child(a, 0) as any));
      fibers.push(yield* Fiber.fork(child(b, 1) as any));
      switch (main as Main) {
        case "joinsA":
          yield* Fiber.join(fibers[0]) as any;
          break;
        case "waitsForB":
          yield* Fiber.wait(fibers[1]);
          break;
        case "interruptsA":
          yield* Fiber.interrupt(fibers[0]);
          break;
        case "sleeps":
          yield* Clock.sleep(3);
          break;
        case "fails":
          yield* Fail.fail("main") as any;
          break;
        case "interruptsSelf":
          yield* Fiber.interrupt(me.self);
          break;
      }
    }).pipe(
      Ask.stop.control((r) => r),
      Kyoot.ensuring(() => {
        log.push("tidy control");
      }),
    ) as any;
    log.push("after");
  });
const go = (s: number[]) => {
  const log: string[] = [];
  const me: { self: any } = { self: null };
  const program = Kyoot.gen(function* () {
    const f: any = yield* Fiber.fork(build(log, me) as any, { name: "outer" });
    me.self = f;
    return yield* Fiber.wait(f);
  });
  const r = run(program as any, { seed: 0, maxSteps: 200, strategy: replay(s) });
  return { log, r: r as any };
};
export const turn = (id: 0 | 1 | 2 | 3) => {
  if (schedule.length >= MAX) return;
  const next = [...schedule, id];
  if (go(next).r.schedule[schedule.length] !== id) return;
  schedule = next;
};
const verdict = (): string => {
  const { log, r } = go(schedule);
  if (!r.exit.ok) return "main got stuck or died";
  const outer = r.exit.value;
  if (!outer.ok && log.includes("after"))
    return "a fiber that did not end with a value ran to its end";
  if (outer.ok && !log.includes("after"))
    return "a fiber ended with a value without running to its end";
  if (new Set(log).size !== log.length) return "cleanup ran twice";
  if (!log.includes("tidy control")) return "cleanup did not run";
  const ends = r.trace.filter((e: any) => e.what.startsWith("done: "));
  if (new Set(ends.map((e: any) => e.fiber)).size !== ends.length) return "a fiber ended twice";
  const forks = r.trace.filter((e: any) => e.what.startsWith("fork ")).length;
  if (ends.length !== forks + 1) return "a fiber outlived main";
  if (log.includes("after") && log.slice(log.indexOf("after")).some((l) => l.startsWith("tidy")))
    return "a fiber outlived the control";
  return "fine";
};
export const everythingEndsProperly = () => verdict() === "fine";
