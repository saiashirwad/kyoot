// Deterministic simulation: runs concurrency effects from kyoot/async on a seeded scheduler.
// import * as Sim from "kyoot/sim"
export { bounded, pct, random, replay } from "./strategy.ts";
export type { Chooser, Strategy } from "./strategy.ts";
export { format, run, showExit, showTime } from "./scheduler.ts";
export { explore, shrink, showShrink } from "./explore.ts";
export type { Check, Cost, Explored, Shrunk } from "./explore.ts";
export type {
  RunOptions,
  SimExit,
  SimKey,
  SimProgram,
  SimResult,
  Simulable,
  Stuck,
  TraceEvent,
} from "./scheduler.ts";
