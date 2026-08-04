import { effect, op } from "./effect.ts";

const ops = effect("random", {
  /** A number from 0 up to, but not including, 1. */
  next: op<void, number>(),
});

export const Random = {
  ...ops,
  /** A whole number from 0 up to, but not including, `max`. */
  int: (max: number) => ops.next().map((x) => Math.floor(x * max)),
};
