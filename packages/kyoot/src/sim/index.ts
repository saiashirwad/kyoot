export { explore, shrink, showShrink } from "./explore.ts";
export type { Check, Cost, Explored, Shrunk } from "./explore.ts";
export { format, showExit } from "./format.ts";
export { run } from "./scheduler.ts";
export type {
  RunOptions,
  SimExit,
  SimOps,
  SimProgram,
  SimResult,
  Stuck,
  TraceEvent,
} from "./scheduler.ts";
export { bounded, pct, random, replay } from "./strategy.ts";
export type { Chooser, Strategy } from "./strategy.ts";
