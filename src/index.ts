import { catchDefect, defer, ensuring, gen, succeed, type Kyoot as KyootType } from "./program.ts";
import type { Row } from "./row.ts";
import { runSync, step } from "./step.ts";

export type Kyoot<A, S extends Row = never> = KyootType<A, S>;
export const Kyoot = { succeed, gen, defer, ensuring, catchDefect, runSync, step };

export { effect, op } from "./effect.ts";
export type { Effect, EffectOp, Handler, OpsOf, OpSpec, Resume } from "./effect.ts";
export type { Body, RowOf, ValueOf } from "./program.ts";
export type { FailOp, FailRow, Op, Row } from "./row.ts";
export { Clock } from "./clock.ts";
export * as Fail from "./fail.ts";
export type { Exit, Interrupted } from "./fail.ts";
export { Fiber, Timeout } from "./fiber.ts";
export { Random } from "./random.ts";
export type { Done, Pending, Step } from "./step.ts";
