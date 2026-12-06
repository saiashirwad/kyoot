// Deterministic simulation: runs concurrency effects from kyoot/async on a seeded scheduler.
// import * as Sim from "kyoot/sim"
export { bounded, pct, random, replay } from "./strategy.ts";
export type { Chooser, Strategy } from "./strategy.ts";
export { delay, Delayed, fail, Failed, format, run, showExit, showTime } from "./scheduler.ts";
export { explore, shrink, showShrink } from "./explore.ts";
export type { Check, Cost, Explored, Shrunk } from "./explore.ts";
export type {
  RunOptions,
  SimExit,
  SimResult,
  Simulable,
  Stuck,
  TraceEvent,
  World,
  WorldContext,
  WorldKeysOf,
} from "./scheduler.ts";
