import { effect, Kyoot, service, type Row } from "../../src/index.ts";
import * as Async from "../../src/async/index.ts";
import * as Fiber from "../../src/async/fiber.ts";
import * as Sim from "../../src/sim/index.ts";

const Version = service("config", {
  version: effect<void, number>(),
  bump: effect<void, number>(),
  load: effect<number, string>(),
});
const Cache = service("cache", {
  get: effect<void, string | undefined>(),
  put: effect<{ version: number; data: string }, void>(),
  clear: effect<void, void>(),
});
const Audit = effect<string, void>()("audit");

export const refresh = Kyoot.gen(function* () {
  for (let i = 0; i < 30; i++) yield* Audit("refresh tick");
  const version = yield* Version.version();
  const data = yield* Version.load(version);
  yield* Cache.put({ version, data });
});

export const update = Kyoot.gen(function* () {
  for (let i = 0; i < 30; i++) yield* Audit("update tick");
  yield* Version.bump();
  for (let i = 0; i < 12; i++) yield* Audit("update notify");
  yield* Cache.clear();
});

const handler = Kyoot.gen(function* () {
  for (let i = 0; i < 40; i++) yield* Cache.get();
});

export const program = Kyoot.gen(function* () {
  const fibers = [
    yield* Fiber.fork(refresh, { name: "refresh" }),
    yield* Fiber.fork(update, { name: "update" }),
    yield* Fiber.fork(handler, { name: "req1" }),
    yield* Fiber.fork(handler, { name: "req2" }),
  ];
  for (const fiber of fibers) yield* Fiber.join(fiber);
});

type Config = {
  readonly version: number;
  readonly cached: { readonly version: number; readonly data: string } | undefined;
};

export const withStore = Kyoot.defer(() => {
  let version = 1;
  let cached: { version: number; data: string } | undefined;
  return program
    .pipe(
      Version.handle({
        version: () => version,
        bump: () => ++version,
        load: (v) => `config v${v}`,
      }),
      Cache.handle({
        get: () => cached?.data,
        put: (entry) => void (cached = entry),
        clear: () => void (cached = undefined),
      }),
      Audit.discard,
    )
    .map((): Config => ({ version, cached }));
});

export const live = () => {
  const state = {
    version: 1,
    cached: undefined as { version: number; data: string } | undefined,
  };
  const io = <A>(f: () => A) => Async.fromPromise(async () => f());
  const handlers = <A, S extends Row>(k: Kyoot<A, S>) =>
    k.pipe(
      Version.handle({
        version: () => io(() => state.version),
        bump: () => io(() => ++state.version),
        load: (v) => io(() => `config v${v}`),
      }),
      Cache.handle({
        get: () => io(() => state.cached?.data),
        put: (entry) => io(() => void (state.cached = entry)),
        clear: () => io(() => void (state.cached = undefined)),
      }),
      Audit.handle(() => io(() => undefined)),
    );
  return { state, handlers };
};

export const runLive = async () => {
  const { state, handlers } = live();
  await Async.runPromise(program.pipe(handlers));
  return current(state);
};

const current = (c: Config) =>
  c.cached === undefined ||
  c.cached.version === c.version ||
  `cache holds v${c.cached.version}, config is v${c.version}`;

export const fresh = (r: Sim.SimResult<Config, unknown>) => !r.exit.ok || current(r.exit.value);

if (import.meta.main) {
  const N = 2000;
  const hits = (strategy: Sim.Strategy) => {
    let n = 0;
    for (let seed = 0; seed < N; seed++) {
      if (fresh(Sim.run(withStore, { seed, strategy })) !== true) n++;
    }
    return n;
  };
  const strategies = [
    Sim.random(),
    Sim.bounded({ preemptions: 2, steps: 200 }),
    Sim.pct({ depth: 2, steps: 200 }),
  ];

  console.log(`Stale cache, ${N} schedules per strategy:\n`);
  for (const s of strategies) {
    const found = Sim.explore(withStore, { seeds: N, check: fresh, strategy: s });
    const n = hits(s);
    console.log(
      `  ${s.name.padEnd(24)} ${String(n).padStart(4)} / ${N} fail; ` +
        (found.ok ? "not found" : `first found at run ${found.runs} (seed ${found.seed})`),
    );
  }

  const found = Sim.explore(withStore, { seeds: N, check: fresh, strategy: strategies[2]! });
  if (found.ok) throw new Error("expected PCT to find the stale cache");
  const { shrunk } = found;
  if (shrunk === undefined) throw new Error("expected a shrunk run");
  console.log(`\n${found.strategy}, seed ${found.seed}: ${found.reason}`);
  console.log(`${Sim.showShrink(shrunk)}\n`);

  const noise = /^(audit|cache\/get)/;
  console.log(
    Sim.format(shrunk.result.trace.filter((e) => !noise.test(e.what))).replace(/^/gm, "    "),
  );

  const again = Sim.run(withStore, {
    seed: found.seed,
    strategy: Sim.replay(shrunk.result.choices),
  });
  const same = Sim.format(again.trace) === Sim.format(shrunk.result.trace);
  console.log(
    `\nReplaying its ${shrunk.result.choices.length} recorded choices: ${same ? "identical trace" : "DIFFERENT trace"}`,
  );

  const verdict = await runLive();
  console.log(
    `\nThe same program under runPromise, live handlers: ${verdict === true ? "cache fresh" : verdict}`,
  );
}
