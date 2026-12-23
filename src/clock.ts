import { effect, op } from "./effect.ts";

export const Clock = effect("clock", {
  sleep: op<number>(),
  now: op<void, number>(),
});
