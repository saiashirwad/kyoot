import { show as json } from "../show.ts";
import type { SimExit, TraceEvent } from "./scheduler.ts";

export const showTime = (ms: number): string => {
  if (ms === Infinity) return "forever";
  if (ms < 1_000) return `${ms}ms`;
  // Before it is split up, or what is left of a minute could round to 60 seconds.
  ms = Math.round(ms);
  if (ms < 60_000) return `${+(ms / 1_000).toFixed(3)}s`;
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = +((ms % 60_000) / 1_000).toFixed(3);
  const ss = `${s < 10 ? "0" : ""}${s}s`;
  return h > 0 ? `${h}h${String(m).padStart(2, "0")}m${ss}` : `${m}m${ss}`;
};

/** A value in a few words: `NotFound("k")` rather than `{"_tag":"NotFound","key":"k"}`. */
export const show = (v: unknown, outer: ReadonlyArray<unknown> = []): string => {
  if (v instanceof Error) return v.message;
  if (outer.includes(v)) return "[Circular]";
  if (typeof v === "object" && v !== null && "_tag" in v && Object.keys(v).length <= 2) {
    const [rest] = Object.entries(v).filter(([k]) => k !== "_tag");
    const tag = String(v._tag);
    return rest === undefined ? tag : `${tag}(${show(rest[1], [...outer, v])})`;
  }
  const text = typeof v === "function" ? "<function>" : json(v);
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
};

export const showExit = (exit: SimExit<unknown, unknown>): string => {
  if (exit.ok) return exit.value === undefined ? "ok" : `ok ${show(exit.value)}`;
  const cause = exit.cause;
  switch (cause._tag) {
    case "Fail":
      return `fail ${show(cause.error)}`;
    case "Defect":
      return `defect ${show(cause.defect)}`;
    case "Interrupted":
      return "interrupted";
    case "Deadlock":
      return `deadlock (${cause.blocked.join("; ")})`;
    case "StepLimit":
      return `gave up after ${cause.steps} steps`;
  }
};

/** A trace as text, one event per line. With `collapse`, a fiber is named once per run of events. */
export const format = (
  trace: ReadonlyArray<TraceEvent>,
  options: { readonly collapse?: boolean } = {},
): string => {
  const { collapse = true } = options;
  // Not Math.max(...lengths): a long trace has more events than a call can take arguments.
  const longest = (texts: ReadonlyArray<string>) =>
    texts.reduce((n, s) => Math.max(n, s.length), 0);
  const width = longest(trace.map((e) => e.fiber));
  const timed = trace.some((e) => e.time > 0);
  const times = trace.map((e) => (timed ? showTime(e.time) : ""));
  const tw = longest(times);
  return trace
    .map((e, i) => {
      const same = collapse && i > 0 && trace[i - 1]!.fiber === e.fiber;
      return `${timed ? `${times[i]!.padStart(tw)}  ` : ""}${(same ? "" : e.fiber).padEnd(width)}  ${e.what}`;
    })
    .join("\n");
};
