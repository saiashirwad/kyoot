import { effect } from "./core.ts";

const random = effect<void, number>()("random");

export const next = random();

export const int = (max: number) => next.map((x) => Math.floor(x * max));
