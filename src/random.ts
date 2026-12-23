import { effect, op } from "./effect.ts";

const ops = effect("random", {
  next: op<void, number>(),
});

export const Random = {
  ...ops,
  int: (max: number) => ops.next().map((x) => Math.floor(x * max)),
};
