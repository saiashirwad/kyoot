import { effect, isKyoot, answering, type Intercept } from "../core.ts";
import type { Kyoot } from "../model.ts";
import type { MergeAll, Op, Row } from "../types.ts";

export type EnvRow<Id extends string, E> = {
  [K in `env/${Id}`]: Op<void, E>;
};

export interface Tag<Id extends string, E> extends Kyoot<E, EnvRow<Id, E>> {
  readonly key: `env/${Id}`;
  readonly intercept: Intercept<`env/${Id}`, void, E>;
  provide(
    impl: E,
  ): <A, S extends Row & Partial<EnvRow<Id, E>>>(
    k: Kyoot<A, S>,
  ) => Kyoot<A, MergeAll<Omit<S, `env/${Id}`>>>;
  provide<S2 extends Row>(
    make: Kyoot<E, S2>,
  ): <A, S extends Row & Partial<EnvRow<Id, E>>>(
    k: Kyoot<A, S>,
  ) => Kyoot<A, MergeAll<Omit<S, `env/${Id}`> | S2>>;
}

export const tag =
  <E>() =>
  <const Id extends string>(id: Id): Tag<Id, E> => {
    const env = effect<void, E>()(`env/${id}` as const);
    const get = env(undefined);
    return Object.assign(get, {
      key: env.key,
      intercept: env.intercept,
      provide: (impl: E | Kyoot<E, Row>) => {
        const withValue = (e: E) => answering(env.key, () => e);
        if (!isKyoot(impl)) return withValue(impl as E);
        return (k: Kyoot<unknown, Row>) => impl.flatMap((e) => withValue(e)(k));
      },
    }) as Tag<Id, E>;
  };
