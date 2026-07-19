import { forEach, type DeclaredEffect } from "../core.ts";
import type { Kyoot } from "../model.ts";
import type { Only, Op, Payload, Row } from "../types.ts";
import { fromPromise } from "./promise.ts";
import { runFiber, type LiveKey } from "./runtime.ts";

export { fromAsyncIterable } from "./promise.ts";

export interface StreamOptions {
  readonly buffer?: number;
}

export function toAsyncIterable<S extends Row & { emit?: Op<unknown, void> }>(
  k: Kyoot<unknown, S> & Only<S, "emit" | LiveKey>,
  options?: StreamOptions,
): AsyncIterable<Payload<S, "emit">>;
export function toAsyncIterable<K extends string, P, S extends Row & { [k in K]?: Op<P, void> }>(
  k: Kyoot<unknown, S> & Only<S, K | LiveKey>,
  effect: DeclaredEffect<K, P, void, any>,
  options?: StreamOptions,
): AsyncIterable<Payload<S, K>>;
export function toAsyncIterable(
  k: Kyoot<unknown, any>,
  effectOrOptions?: DeclaredEffect<any, any, void, any> | StreamOptions,
  maybeOptions?: StreamOptions,
): AsyncIterable<any> {
  const isEffect = typeof effectOrOptions === "function" && "key" in effectOrOptions;
  const key: string = isEffect ? effectOrOptions.key : "emit";
  const options = (isEffect ? maybeOptions : effectOrOptions) ?? {};
  return {
    [Symbol.asyncIterator]() {
      const capacity = Math.max(1, options.buffer ?? 16);
      const buffer: unknown[] = [];
      let finished = false;
      let failed = false;
      let failure: unknown;
      let wake = () => {};
      let drain = () => {};
      const fiber = runFiber(
        k.pipe(
          forEach(key, (e) => {
            buffer.push(e);
            if (buffer.length < capacity) {
              wake();
              return;
            }
            const parked = new Promise<void>((r) => (drain = r));
            wake();
            return fromPromise(() => parked);
          }),
        ) as never,
      );
      fiber.promise.then(
        () => ((finished = true), wake()),
        (e: unknown) => ((failed = true), (failure = e), (finished = true), wake()),
      );
      return {
        async next() {
          while (buffer.length === 0 && !finished) await new Promise<void>((r) => (wake = r));
          if (buffer.length > 0) {
            const value = buffer.shift()!;
            drain();
            return { value, done: false };
          }
          if (failed) throw failure;
          return { value: undefined, done: true };
        },
        async return() {
          fiber.interrupt();
          await fiber.promise.catch(() => {});
          return { value: undefined, done: true };
        },
      };
    },
  };
}
