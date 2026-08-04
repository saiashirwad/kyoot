import { effect, op } from "./core.ts";

export const Clock = effect("clock", {
  /** Waits this many milliseconds. */
  sleep: op<number>(),
  /** The time, in milliseconds. */
  now: op<void, number>(),
});
