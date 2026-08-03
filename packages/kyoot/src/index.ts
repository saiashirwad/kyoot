import { now, sleep } from "./clock.ts";
import { catchDefect, defer, ensuring, gen, isKyoot, lift, perRun, succeed, sync } from "./core.ts";
import { all, fork, interrupt, join, race, timeout, wait, yieldNow } from "./kernel.ts";
import type { Fiber as FiberHandle } from "./kernel.ts";
import type { Kyoot as KyootType } from "./model.ts";
import { int, next } from "./random.ts";
import { runSync, step } from "./step.ts";
import type { Row } from "./types.ts";

export { effect } from "./core.ts";
export { Timeout } from "./kernel.ts";
export type {
  Body,
  BodyRow,
  BodyValue,
  CleanupRow,
  Control,
  DeclaredEffect,
  EffectSpec,
  Handle,
  Intercept,
  Resume,
} from "./core.ts";
export type { Done, Pending, Step } from "./step.ts";
export type { Answer, MergeAll, Only, Op, Payload, Row } from "./types.ts";
export type { RowsOf } from "./model.ts";
export type { ConcurrencyKey, ConcurrencyRow, Exit, ForkRequest, Interrupted } from "./kernel.ts";
export * as Fail from "./fail.ts";

export type Kyoot<A, S extends Row = {}> = KyootType<A, S>;
export const Kyoot = {
  succeed,
  sync,
  gen,
  defer,
  perRun,
  ensuring,
  catchDefect,
  isKyoot,
  lift,
  runSync,
  step,
};

export const Clock = { sleep, now };

export const Random = { next, int };

export const Fiber = { fork, join, wait, interrupt, yieldNow, all, race, timeout };

export type Fiber<A, E = never> = FiberHandle<A, E>;
