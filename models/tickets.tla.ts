import { atTheSameTimeSafely, withStore } from "../examples/tickets.ts";
import { run } from "../src/sim/scheduler.ts";
import { replay } from "../src/sim/strategy.ts";
import { withTurn } from "./schedules.ts";

let schedule: number[] = [];
const go = (s: number[]) =>
  run(withStore(atTheSameTimeSafely) as any, {
    seed: 0,
    strategy: replay(s),
  });
export const turn = (id: 0 | 1 | 2) => {
  if (schedule.length >= 16) return;
  schedule = withTurn(schedule, id, (turns) => go(turns).schedule);
};
const verdict = (): string =>
  (go(schedule).exit as any).value.charged.length === 1 ? "fine" : "not sold once";
export const soldOnce = () => verdict() === "fine";
