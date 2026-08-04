import {
  catchDefect,
  defer,
  ensuring,
  gen,
  isKyoot,
  succeed,
  type Kyoot as Program,
  type Row,
} from "./core.ts";
import { runSync, step } from "./step.ts";

export type Kyoot<A, S extends Row = never> = Program<A, S>;
export const Kyoot = { succeed, gen, defer, ensuring, catchDefect, isKyoot, runSync, step };

export { effect, op } from "./core.ts";
export type {
  Body,
  Effect,
  EffectOp,
  FailOp,
  FailRow,
  Handler,
  Op,
  OpsOf,
  OpSpec,
  Resume,
  Row,
  RowOf,
  ValueOf,
} from "./core.ts";
export { Clock } from "./clock.ts";
export * as Fail from "./fail.ts";
export type { Exit, Interrupted } from "./fail.ts";
export { Fiber, Timeout } from "./fiber.ts";
export { Random } from "./random.ts";
export type { Done, Pending, Step } from "./step.ts";
