// Two fans want the last ticket, in every schedule. `buyTicket` is left out: it sells it twice.
import { atTheSameTimeSafely, withStore } from "../examples/tickets.ts";
import { run } from "../src/sim/scheduler.ts";
import { replay } from "../src/sim/strategy.ts";

let schedule: number[] = [];
const go = (s: number[]) =>
  run(withStore(atTheSameTimeSafely) as any, {
    seed: 0,
    strategy: replay(s),
  });
export const turn = (id: 0 | 1 | 2) => {
  if (schedule.length >= 16) return;
  const next = [...schedule, id];
  if (go(next).schedule[schedule.length] !== id) return;
  schedule = next;
};
const verdict = (): string =>
  (go(schedule).exit as any).value.charged.length === 1 ? "fine" : "not sold once";
export const soldOnce = () => verdict() === "fine";
