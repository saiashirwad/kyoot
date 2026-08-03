import {
  catchDefect,
  defer,
  ensuring,
  gen,
  isKyoot,
  succeed,
  sync,
  type Kyoot as KyootType,
  type Row,
} from "./core.ts";
import { runSync, step } from "./step.ts";

export { effect } from "./core.ts";
export { Timeout } from "./kernel.ts";
export { FAIL_ID, FAIL_KEY } from "./core.ts";
export { Clock } from "./clock.ts";
export { Random } from "./random.ts";
export { Fiber } from "./kernel.ts";
export type { Control, DeclaredEffect, EffectSpec, Handle, Intercept, Resume } from "./core.ts";
export type { Done, Pending, Step } from "./step.ts";
export type {
  AnswerOf,
  AnyOp,
  Body,
  BodyRow,
  BodyValue,
  NameOf,
  OnlySubset,
  OnlyU,
  Op,
  OpId,
  PayloadOf,
  Row,
  RowU,
  RowsOf,
  TokenOf,
} from "./core.ts";
export type {
  ConcurrencyRow,
  ForkOp,
  ForkRequest,
  InterruptOp,
  JoinOp,
  Spawning,
  YieldOp,
} from "./kernel.ts";
export type { Exit, FailOp, FailPayload, FailRow, Interrupted, WithoutFail } from "./fail.ts";
export type { NowOp, SleepOp } from "./clock.ts";
export type { RandomOp } from "./random.ts";
export * as Fail from "./fail.ts";

export type Kyoot<A, S extends Row = never> = KyootType<A, S>;
export const Kyoot = {
  succeed,
  sync,
  gen,
  defer,
  ensuring,
  catchDefect,
  isKyoot,
  runSync,
  step,
};
