import { effect } from "./core.ts";
import type { Op } from "./types.ts";

export type ClockRow = { "clock/sleep": Op<number, void>; "clock/now": Op<void, number> };

const sleepOp = effect<number, void>()("clock/sleep");
const nowOp = effect<void, number>()("clock/now");

export const sleep = sleepOp;

export const now = nowOp();
