import { catchDefect, defer, ensuring, gen, isKyoot, lift, perRun, succeed, sync } from "./core.ts";
import type { Kyoot as KyootType } from "./model.ts";
import { runSync, step } from "./step.ts";
import type { Row } from "./types.ts";

export { effect, service } from "./core.ts";
export type {
  Body,
  BodyRow,
  BodyValue,
  CleanupRow,
  Collect,
  Control,
  DeclaredEffect,
  Discard,
  EffectSpec,
  Handle,
  Intercept,
  Resume,
  Service,
} from "./core.ts";
export type { Done, Pending, Step } from "./step.ts";
export type { Answer, MergeAll, Only, Op, Payload, Row } from "./types.ts";
export type { RowsOf } from "./model.ts";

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
