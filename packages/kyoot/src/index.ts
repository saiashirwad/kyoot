import { now, sleep } from "./clock.ts";
import { catchDefect, defer, ensuring, gen, isKyoot, succeed, sync } from "./core.ts";
import { all, fork, interrupt, join, race, timeout, wait, yieldNow } from "./kernel.ts";
import type { Fiber as FiberHandle } from "./kernel.ts";
import type { Kyoot as KyootType } from "./model.ts";
import { int, next } from "./random.ts";
import { runSync, step } from "./step.ts";
import type { Row } from "./types.ts";

export { effect } from "./core.ts";
export { Timeout } from "./kernel.ts";
export { FAIL_ID, FAIL_KEY } from "./model.ts";
export type { Control, DeclaredEffect, EffectSpec, Handle, Intercept, Resume } from "./core.ts";
export type { Done, Pending, Step } from "./step.ts";
export type {
  AnswerOf,
  AnyOp,
  NameOf,
  OnlySubset,
  OnlyU,
  Op,
  OpId,
  PayloadOf,
  Row,
  RowU,
  TokenOf,
} from "./types.ts";
export type { Body, BodyRow, BodyValue, RowsOf } from "./model.ts";
export type {
  ConcurrencyRow,
  Exit,
  ForkOp,
  ForkRequest,
  InterruptOp,
  Interrupted,
  JoinOp,
  Spawning,
  YieldOp,
} from "./kernel.ts";
export type { FailOp, FailPayload, FailRow, WithoutFail } from "./fail.ts";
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

export const Clock = { sleep, now };

export const Random = { next, int };

export const Fiber = { fork, join, wait, interrupt, yieldNow, all, race, timeout };

export type Fiber<A, E = never> = FiberHandle<A, E>;
