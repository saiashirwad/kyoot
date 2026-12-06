import { effect, Kyoot, type Row } from "../../src/index.ts";
import * as Fail from "../../src/effects/fail.ts";
import * as Random from "../../src/effects/random.ts";
import * as Async from "../../src/async/index.ts";
import * as Clock from "../../src/async/clock.ts";
import * as Fiber from "../../src/async/fiber.ts";
import * as Sim from "../../src/sim/index.ts";

type ChargeRequest = { readonly order: string; readonly cents: number; readonly key?: string };
const Gateway = effect<ChargeRequest, { readonly status: 200 | 503 }>()("gateway/charge");

class GaveUp {
  readonly _tag = "GaveUp";
}

const pay = (order: string, cents: number, options: { readonly idempotent: boolean }) =>
  Kyoot.gen(function* () {
    for (let attempt = 1; attempt <= 8; attempt++) {
      const key = options.idempotent ? `${order}-charge` : undefined;
      const reply = yield* Fail.run(
        Fiber.timeout(10_000, Gateway({ order, cents, key }), { name: "charge" }),
      );
      if (reply.ok && reply.value.status === 200) return `paid on attempt ${attempt}`;
      yield* Clock.sleep(Math.min(30_000 * 2 ** (attempt - 1), 3_600_000));
    }
    return yield* Fail.fail(new GaveUp());
  });

export const withGateway = <A, S extends Row>(program: Kyoot<A, S>) =>
  Kyoot.defer(() => {
    const charges: string[] = [];
    const seen = new Set<string>();
    const handler = Gateway.handle((req) =>
      Kyoot.gen(function* () {
        const roll = yield* Random.next;
        if (roll < 0.3) {
          yield* Clock.sleep(200);
          return { status: 503 as const };
        }
        if (req.key === undefined || !seen.has(req.key)) charges.push(req.order);
        if (req.key !== undefined) seen.add(req.key);
        yield* Clock.sleep(roll < 0.5 ? 7_200_000 : 300);
        return { status: 200 as const };
      }),
    );
    return program.pipe(handler, Fail.run).map((outcome) => ({ outcome, charges }));
  });

export const chargedOnce = (
  r: Sim.SimResult<
    { readonly outcome: Fail.Result<unknown, unknown>; readonly charges: readonly string[] },
    unknown
  >,
) => {
  if (!r.exit.ok) return `unexpected ${Sim.showExit(r.exit)}`;
  const n = r.exit.value.charges.length;
  return n <= 1 || `order charged ${n} times (${Sim.showExit(r.exit.value.outcome)})`;
};

export const naive = pay("order-42", 4_999, { idempotent: false });
export const safe = pay("order-42", 4_999, { idempotent: true });

export const liveGateway = () => {
  const charges: string[] = [];
  const handlers = <A, S extends Row>(k: Kyoot<A, S>) =>
    k.pipe(
      Gateway.handle((req) =>
        Async.fromPromise(
          () =>
            new Promise<{ status: 200 }>((resolve) =>
              setTimeout(() => (charges.push(req.order), resolve({ status: 200 })), 5),
            ),
        ),
      ),
    );
  return { charges, handlers };
};

export const runLive = async () => {
  const { charges, handlers } = liveGateway();
  const value = await Async.runPromise(safe.pipe(handlers, Fail.run));
  return { value, charges };
};

if (import.meta.main) {
  const t0 = performance.now();
  let simulated = 0;
  let longest = 0;
  const simSafe = withGateway(safe);
  for (let seed = 0; seed < 1000; seed++) {
    const r = Sim.run(simSafe, { seed });
    simulated += r.now;
    longest = Math.max(longest, r.now);
  }
  const ms = (performance.now() - t0).toFixed(0);
  console.log(
    `1000 runs, ${Sim.showTime(simulated)} of simulated time (longest ${Sim.showTime(longest)}) in ${ms}ms\n`,
  );

  const found = Sim.explore(withGateway(naive), { seeds: 1000, check: chargedOnce });
  if (found.ok) throw new Error("expected a double charge");
  console.log(`Without an idempotency key, seed ${found.seed}: ${found.reason}\n`);
  const { shrunk } = found;
  if (shrunk === undefined) throw new Error("expected a shrunk run");
  console.log(`    (${Sim.showShrink(shrunk)})\n`);
  console.log(Sim.format(shrunk.result.trace).replace(/^/gm, "    "));

  const fixed = Sim.explore(simSafe, { seeds: 1000, check: chargedOnce });
  console.log(
    `\nWith an idempotency key: ${fixed.ok ? "all 1000 seeds charge at most once" : `seed ${fixed.seed} fails`}`,
  );

  const t1 = performance.now();
  const live = await runLive();
  console.log(
    `\nThe same program under runPromise, live gateway: ${Sim.showExit(live.value)}, ${live.charges.length} charge (${(performance.now() - t1).toFixed(0)}ms)`,
  );
}
