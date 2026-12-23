import { Clock, effect, Fail, Fiber, Kyoot, op, Random } from "kyoot";
import * as Sim from "kyoot/sim";

const Gateway = effect("gateway", { charge: op<{ readonly key?: string }, 200 | 503>() });

const pay = (key?: string) =>
  Fiber.timeout(10_000, Gateway.charge(key === undefined ? {} : { key })).pipe(
    Fail.catchAll(() => 503 as const),
    (k) => k.flatMap((status) => (status === 200 ? Kyoot.succeed(status) : Fail.fail("unpaid"))),
    Fail.retry({ times: 8, delay: (attempt) => 30_000 * 2 ** attempt }),
    Fail.run,
  );

export const payment = (idempotent: boolean) =>
  Kyoot.defer(() => {
    let charges = 0;
    const seen = new Set<string>();
    const gateway = Gateway.charge.handle(function* ({ key }) {
      const luck = yield* Random.next();
      if (luck < 0.3) return 503;
      if (key === undefined || !seen.has(key)) charges++;
      if (key !== undefined) seen.add(key);
      yield* Clock.sleep(luck < 0.5 ? 7_200_000 : 300);
      return 200;
    });
    return pay(idempotent ? "order-1" : undefined)
      .pipe(gateway)
      .map(() => charges);
  });

export const chargedOnce: Sim.Check<number, unknown> = ({ exit }) =>
  exit.ok && (exit.value <= 1 || `charged ${exit.value} times`);

if (import.meta.main) {
  const found = Sim.explore(payment(false), { seeds: 500, check: chargedOnce });
  if (found.ok) throw new Error("expected to find a double charge");
  console.log(`Without a key: ${found.reason}, in run ${found.runs}`);
  console.log(Sim.format(found.result.trace).replace(/^/gm, "  "));

  const fixed = Sim.explore(payment(true), { seeds: 500, check: chargedOnce });
  console.log(`\nWith a key: ${fixed.ok ? `${fixed.runs} runs pass` : fixed.reason}`);
}
