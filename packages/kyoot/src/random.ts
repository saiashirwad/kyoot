import { effect } from "./core.ts";
import type { Op, OpId } from "./types.ts";

export const RANDOM_ID = Symbol("random");

export type RandomOp = Op<OpId<typeof RANDOM_ID, "random">, void, number>;

const random = effect<void, number>()(RANDOM_ID, "random");

export const next = random();

export const int = (max: number) => next.map((x) => Math.floor(x * max));
