import assert from "node:assert/strict";
import { effect, Kyoot, op, type Row } from "../src/index.ts";

/** A step that is waiting for an answer. */
export const pending = <T extends { readonly done: boolean }>(step: T) => {
  assert.equal(step.done, false);
  return step as Extract<T, { readonly done: false }>;
};

/** State that lasts for one run. */
export const makeVar =
  <V>() =>
  <const Name extends string>(name: Name) => {
    const ops = effect(`var/${name}`, {
      get: op<void, V>(),
      set: op<V>(),
      update: op<(value: V) => V>(),
    });
    const run =
      (initial: V) =>
      <A, S extends Row>(k: Kyoot<A, S>) =>
        Kyoot.defer(() => {
          let value = initial;
          return k
            .pipe(
              ops.handle({
                // Wrapped, because V might itself be a program.
                get: () => Kyoot.succeed(value),
                set: (v) => {
                  value = v;
                },
                update: (f) => {
                  value = f(value);
                },
              }),
            )
            .map((result) => [result, value] as const);
        });
    return { ...ops, run };
  };

/** Answers a void op by collecting what it is sent. */
export const collect =
  <P>(handle: (answer: (payload: P) => void) => (k: Kyoot<any, any>) => Kyoot<any, any>) =>
  <A>(k: Kyoot<A, any>): Kyoot<readonly [A, P[]]> =>
    Kyoot.defer(() => {
      const seen: P[] = [];
      const collecting = handle((payload) => {
        seen.push(payload);
      });
      return collecting(k).map((result) => [result, seen]);
    }) as never;

const scope = effect("scope", {
  acquire: op<
    {
      readonly open: Kyoot<unknown, any>;
      readonly close: (resource: any) => unknown;
    },
    unknown
  >(),
});

/** Resources that are closed when their scope ends, newest first. */
export const Resource = {
  /** `open` runs here, so the handlers around this answer it. */
  acquire: <R>(open: Kyoot<R, any>, close: (resource: R) => unknown): Kyoot<R, any> =>
    scope.acquire({ open, close }) as never,

  run: (k: Kyoot<any, any>): Kyoot<any> =>
    Kyoot.defer(() => {
      const opened: Array<() => unknown> = [];
      return k.pipe(
        scope.acquire.control(({ open, close }, resume) =>
          resume.with(
            open.map((resource) => {
              opened.unshift(() => close(resource));
              return resource;
            }) as never,
          ),
        ),
        Kyoot.ensuring(function* () {
          const failed: unknown[] = [];
          for (const close of opened) {
            yield* Kyoot.defer(close).pipe(Kyoot.catchDefect((defect) => failed.push(defect)));
          }
          if (failed.length > 0) throw failed[0];
        }),
      );
    }) as never,
};
