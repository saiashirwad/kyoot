import { effect, Fiber, Kyoot, op } from "../src/index.ts";
import type { Check } from "../src/sim/index.ts";

const Counter = effect("counter", { read: op<void, number>(), write: op<number>() });
const Idle = effect("idle", { tick: op() });

const ticks = function* (n: number) {
  for (let i = 0; i < n; i++) yield* Idle.tick();
};
const idle = Idle.tick.handle(() => {});

const increment = Kyoot.gen(function* () {
  yield* ticks(5);
  yield* Counter.write((yield* Counter.read()) + 1);
});

export const lostUpdate = Kyoot.defer(() => {
  let count = 0;
  const counter = Counter.handle({
    read: () => count,
    write: (value) => {
      count = value;
    },
  });
  const others = Kyoot.gen(() => ticks(6));
  return Fiber.all([increment, increment, others])
    .pipe(counter, idle)
    .map(() => count);
});

export const nothingLost: Check<number, unknown> = ({ exit }) => exit.ok && exit.value === 2;

const Config = effect("config", { version: op<void, number>(), bump: op() });
const Cache = effect("cache", {
  get: op<void, number | undefined>(),
  put: op<number>(),
  clear: op(),
});

const refresh = Kyoot.gen(function* () {
  yield* ticks(30);
  yield* Cache.put(yield* Config.version());
});

const update = Kyoot.gen(function* () {
  yield* ticks(30);
  yield* Config.bump();
  yield* ticks(12);
  yield* Cache.clear();
});

const request = Kyoot.gen(function* () {
  for (let i = 0; i < 40; i++) yield* Cache.get();
});

export const staleCache = Kyoot.defer(() => {
  let version = 1;
  let cached: number | undefined;
  const store = Cache.handle({
    get: () => cached,
    put: (value) => {
      cached = value;
    },
    clear: () => {
      cached = undefined;
    },
  });
  const config = Config.handle({
    version: () => version,
    bump: () => {
      version++;
    },
  });
  return Fiber.all([refresh, update, request, request], { names: ["refresh", "update"] })
    .pipe(store, config, idle)
    .map(() => ({ version, cached }));
});

export const cacheIsFresh: Check<{ version: number; cached: number | undefined }, unknown> = ({
  exit,
}) => {
  if (!exit.ok) return false;
  const { version, cached } = exit.value;
  return cached === undefined || cached === version || `cached ${cached}, but it is ${version}`;
};
