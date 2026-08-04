// Two fans want the last ticket. The simulator finds the schedule that sells it twice.
import { effect, Fiber, Kyoot, op, type Row } from "kyoot";
import * as Sim from "kyoot/sim";

const Db = effect("db", {
  get: op<string, number>(),
  set: op<{ key: string; value: number }>(),
  cas: op<{ key: string; expected: number; value: number }, boolean>(),
});
const Payments = effect("payments", { charge: op<{ fan: string; cents: number }>() });

export const buyTicket = (fan: string) =>
  Kyoot.gen(function* () {
    const left = yield* Db.get("tickets");
    if (left === 0) return `${fan}: sold out`;
    yield* Payments.charge({ fan, cents: 9_900 });
    yield* Db.set({ key: "tickets", value: left - 1 });
    return `${fan}: got a ticket`;
  });

export const buyTicketSafely = (fan: string) =>
  Kyoot.gen(function* () {
    while (true) {
      const left = yield* Db.get("tickets");
      if (left === 0) return `${fan}: sold out`;
      if (yield* Db.cas({ key: "tickets", expected: left, value: left - 1 })) break;
    }
    yield* Payments.charge({ fan, cents: 9_900 });
    return `${fan}: got a ticket`;
  });

export const oneAfterTheOther = Kyoot.gen(function* () {
  return [yield* buyTicket("alice"), yield* buyTicket("bob")];
});

const names = ["alice", "bob"];
export const atTheSameTime = Fiber.all(names.map(buyTicket), { names });
export const atTheSameTimeSafely = Fiber.all(names.map(buyTicketSafely), { names });

/** Runs a program against a store with one ticket left, and tells who was charged. */
export const withStore = <A, S extends Row>(program: Kyoot<A, S>) =>
  Kyoot.defer(() => {
    const db = new Map([["tickets", 1]]);
    const charged: string[] = [];
    return program
      .pipe(
        Db.handle({
          get: (key) => db.get(key) ?? 0,
          set: ({ key, value }) => {
            db.set(key, value);
          },
          cas: ({ key, expected, value }) => db.get(key) === expected && (db.set(key, value), true),
        }),
        Payments.handle({
          charge: ({ fan }) => {
            charged.push(fan);
          },
        }),
      )
      .map((value) => ({ value, charged }));
  });

export const noOversell = (r: Sim.SimResult<{ readonly charged: readonly string[] }, unknown>) =>
  !r.exit.ok ||
  r.exit.value.charged.length <= 1 ||
  `sold 1 ticket to ${r.exit.value.charged.length} fans`;

if (import.meta.main) {
  const print = (title: string, text: string) =>
    console.log(`${title}\n${text.replace(/^/gm, "  ")}\n`);

  const calm = Sim.run(withStore(oneAfterTheOther), { seed: 0 });
  print("One after the other:", Sim.showExit(calm.exit));

  const found = Sim.explore(withStore(atTheSameTime), { seeds: 1_000, check: noOversell });
  if (found.ok || found.shrunk === undefined) throw new Error("expected to find the oversell");
  print(`At the same time: ${found.reason}`, Sim.format(found.shrunk.result.trace));

  const fixed = Sim.explore(withStore(atTheSameTimeSafely), { seeds: 1_000, check: noOversell });
  print("With compare-and-set:", fixed.ok ? `${fixed.runs} schedules pass` : fixed.reason);
}
