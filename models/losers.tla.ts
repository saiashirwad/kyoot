import { Clock, Fail, Fiber, Kyoot } from "../src/index.ts";
import { run } from "../src/sim/scheduler.ts";
import { replay } from "../src/sim/strategy.ts";
import { withTurn } from "./schedules.ts";

const MAX = 40;
let program!:
  | "race"
  | "race to fail"
  | "all, one fails"
  | "timeout"
  | "two at a time"
  | "one and a half";
let loser!: "quick" | "slow" | "forks";
let schedule: number[] = [];

const go = (turns: number[]) => {
  const log: string[] = [];
  let active = 0;
  let most = 0;
  const lose = Clock.sleep(9).pipe(
    Kyoot.ensuring(function* () {
      log.push("begin");
      if (loser === "slow") yield* Clock.sleep(4);
      if (loser === "forks") {
        yield* Fiber.join(yield* Fiber.fork(Clock.sleep(4).map(() => log.push("helper"))));
      }
      log.push("end");
    }),
  );
  const counted = Kyoot.gen(function* () {
    most = Math.max(most, ++active);
    yield* Clock.sleep(1);
    active--;
  });
  const build = (): Kyoot<unknown, any> => {
    switch (program) {
      case "race":
        return Fiber.race([lose, Clock.sleep(1).map(() => "won")]);
      case "race to fail":
        return Fail.run(Fiber.race([lose, Clock.sleep(1).flatMap(() => Fail.fail("lost"))]));
      case "all, one fails":
        return Fail.run(Fiber.all([lose, Clock.sleep(1).flatMap(() => Fail.fail("lost"))]));
      case "timeout":
        return Fail.run(Fiber.timeout(1, lose));
      case "two at a time":
        return Fiber.all([counted, counted, counted], { concurrency: 2 });
      case "one and a half":
        return Fiber.all([counted, counted, counted], { concurrency: 1.5 });
    }
  };
  const main = build().map(() => log.push("returned"));
  const result = run(main as any, { seed: 0, maxSteps: 200, strategy: replay(turns) });
  return { log: log.join(), most, active, result };
};

export const turn = (id: 0 | 1 | 2 | 3) => {
  if (schedule.length >= MAX) return;
  schedule = withTurn(schedule, id, (turns) => go(turns).result.schedule);
};

const verdict = (): string => {
  const { log, most, active, result } = go(schedule);
  if (!result.exit.ok) return "stuck";
  if (program === "two at a time") return most === 2 && active === 0 ? "fine" : "not two";
  if (program === "one and a half") return most === 1 && active === 0 ? "fine" : "more than one";
  const cleaned = loser === "forks" ? "begin,helper,end,returned" : "begin,end,returned";
  return log === cleaned || log === "returned" ? "fine" : log;
};
export const losersCleanUpFirst = () => verdict() === "fine";
