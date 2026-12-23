// Handlers stack. An op performed inside its own handler goes to the next handler out, so a cache is
// a layer over any store, and a log of what reaches the store is a layer in between.
import { effect, Kyoot, op, type Row } from "kyoot";

const Db = effect("db", {
  get: op<string, number>(),
  set: op<{ key: string; value: number }>(),
});

export const cached = <A, S extends Row>(program: Kyoot<A, S>) =>
  Kyoot.defer(() => {
    const cache = new Map<string, number>();
    return program.pipe(
      Db.handle({
        *get(key) {
          const value = cache.get(key) ?? (yield* Db.get(key));
          cache.set(key, value);
          return value;
        },
        set({ key, value }) {
          cache.set(key, value);
          return Db.set({ key, value });
        },
      }),
    );
  });

export const logged = (log: string[]) =>
  Db.get.handle((key) => {
    log.push(`get ${key}`);
    return Db.get(key);
  });

export const inMemory = (db: Map<string, number>) =>
  Db.handle({
    get: (key) => db.get(key) ?? 0,
    set: ({ key, value }) => {
      db.set(key, value);
    },
  });

export const visit = Kyoot.gen(function* () {
  yield* Db.set({ key: "visits", value: (yield* Db.get("visits")) + 1 });
  return yield* Db.get("visits");
});

if (import.meta.main) {
  const log: string[] = [];
  const store = inMemory(new Map([["visits", 41]]));
  console.log(visit.pipe(cached, logged(log), store, Kyoot.runSync), log);
  log.length = 0;
  console.log(visit.pipe(logged(log), store, Kyoot.runSync), log);
}
