import { effect, type Op, type OpId } from "./core.ts";

export const SLEEP_ID = Symbol("clock/sleep");
export const NOW_ID = Symbol("clock/now");

export type SleepOp = Op<OpId<typeof SLEEP_ID, "clock/sleep">, number, void>;
export type NowOp = Op<OpId<typeof NOW_ID, "clock/now">, void, number>;
export type ClockRow = SleepOp | NowOp;

const sleepOp = effect<number, void>()(SLEEP_ID, "clock/sleep");
const nowOp = effect<void, number>()(NOW_ID, "clock/now");

export const sleep = sleepOp;
export const now = nowOp();

export const Clock = { sleep, now };
