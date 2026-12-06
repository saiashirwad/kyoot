/**
 * Hours of retries in milliseconds: timeouts, backoff and a flaky gateway under virtual time.
 *
 * pay() charges an order through a payment gateway, giving each attempt 10s (Async.timeout) and
 * retrying 503s and timeouts with exponential backoff (30s, 1m, 2m, ... up to an hour). The fake
 * gateway is an ordinary Kyoot handler using Random.next() and Clock.sleep(): sometimes it answers
 * 503, and sometimes it charges the card but then hangs for two hours (a lost response). Every run
 * spans minutes to hours of simulated time and finishes at once, because Sim only moves the clock
 * when every fiber is waiting.
 *
 * The hang exposes a real bug: the charge went through, the client timed out and retried, and the
 * customer paid twice. Sending an idempotency key with every attempt fixes it.
 *
 *   node packages/kyoot/examples/sim/payments.ts
 */
import { effect, Kyoot, type Row } from "../../src/index.ts";
import * as Fail from "../../src/effects/fail.ts";
import * as Random from "../../src/effects/random.ts";
import { Async, Clock, runPromise } from "../../src/async/index.ts";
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
        Async.timeout(10_000, Gateway({ order, cents, key }), { name: "charge" }),
      );
      if (reply.ok && reply.value.status === 200) return `paid on attempt ${attempt}`;
      yield* Clock.sleep(Math.min(30_000 * 2 ** (attempt - 1), 3_600_000));
    }
    return yield* Fail.fail(new GaveUp());
  });

// The fake gateway: 30% quick 503, 20% charges then hangs for 2h, else charges in 300ms.
// A request with an idempotency key it has already seen is answered without charging again.
export const withGateway =
  <A, S extends Row>(program: Kyoot<A, S>) =>
  () => {
    const charges: string[] = [];
    const seen = new Set<string>();
    const handler = Gateway.handle((req) =>
      Kyoot.gen(function* () {
        const roll = yield* Random.next();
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
  };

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

// A live gateway for the same key: a real 5ms round trip that always charges. Handlers cross forks
// automatically, including the one Async.timeout forks for each attempt.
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
  const value = await runPromise(safe.pipe(handlers, Fail.run));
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
