import * as Fail from "../effects/fail.ts";
import type { Err } from "../effects/fail.ts";
import { Machine, wrapHandlers, type Outcome } from "../machine.ts";
import type { AnyKyoot, Kyoot } from "../model.ts";
import type { Only, Payload, Row } from "../types.ts";
import type { ConcurrencyKey, Exit, Fiber, ForkRequest } from "../async/effects.ts";
import { guarded } from "./guard.ts";
import { prng, random, type Strategy } from "./strategy.ts";

export type Stuck =
  | { readonly _tag: "Deadlock"; readonly blocked: ReadonlyArray<string> }
  | { readonly _tag: "StepLimit"; readonly steps: number };

export type SimExit<E, A> = Exit<E, A> | Err<Stuck>;

export interface TraceEvent {
  readonly time: number;
  readonly fiber: string;
  readonly what: string;
}

// Keys the scheduler answers itself. Everything else must be handled by ordinary Kyoot handlers
// (which cross forks automatically). Promise interop ("async") cannot run in a simulation.
export type SimKey = ConcurrencyKey | "random" | "fail";

export type Simulable<S extends Row> = Only<S, SimKey>;

export type SimProgram<A, S extends Row> =
  | (Kyoot<A, S> & Simulable<S>)
  | (() => Kyoot<A, S> & Simulable<S>);

export interface RunOptions {
  // Seeds the strategy and Random.next().
  readonly seed: number;
  // Who runs next (default: Sim.random()). Sim.replay(choices) reruns a recorded schedule.
  readonly strategy?: Strategy;
  // Scheduling decisions before giving up with StepLimit (a livelock guard).
  readonly maxSteps?: number;
  // While it runs, Date.now, Math.random, timers, fetch and crypto randomness throw (they would
  // break determinism). Default true; false lets them through.
  readonly guard?: boolean;
}

export interface SimResult<A, E> {
  readonly seed: number;
  readonly strategy: string;
  // The scheduler's choice at each step (an index into the runnable fibers): Sim.replay(choices).
  readonly choices: ReadonlyArray<number>;
  // The fiber id that ran at each step, and how many of those steps switched away from a fiber that
  // could have kept running (the preemptions; switching because it blocked is free).
  readonly schedule: ReadonlyArray<number>;
  readonly preemptions: number;
  readonly exit: SimExit<E, A>;
  readonly trace: ReadonlyArray<TraceEvent>;
  readonly now: number;
  readonly steps: number;
}

export type FailOf<S> = Payload<S, "fail">;

type Next =
  | { readonly kind: "start" }
  | { readonly kind: "continue" }
  | { readonly kind: "resume"; readonly value: unknown }
  | { readonly kind: "raise"; readonly error: unknown }
  | { readonly kind: "cancel" };

type Status = "runnable" | "running" | "sleeping" | "joining" | "draining" | "done";

interface FiberState {
  readonly handle: Fiber<unknown, unknown>;
  readonly machine: Machine;
  readonly program: AnyKyoot;
  readonly parent: FiberState | undefined;
  readonly children: Set<FiberState>;
  readonly joiners: Array<{ readonly fiber: FiberState; readonly answer: "exit" | "void" }>;
  status: Status;
  next: Next;
  interrupting: boolean;
  until: number;
  waitingOn: FiberState | undefined;
  exit: Exit<unknown, unknown> | undefined;
}

const INTERRUPTED: Exit<never, never> = { ok: false, cause: { _tag: "Interrupted" } };

/**
 * Runs a program and every fiber it forks on one thread, with a seeded scheduler.
 *
 * - Every effect a fiber performs (including handled service ops) is a scheduling point: the fiber
 *   goes back to the runnable set and the seed picks who runs next.
 * - Time is virtual: it only moves when no fiber can run, straight to the next sleeper's deadline.
 * - Nothing runnable and nobody sleeping, but main is not done: a Deadlock, reported with what each
 *   fiber waits on.
 * - Structured concurrency: when a fiber's body ends, its unfinished children are interrupted, and
 *   the fiber counts as done only once all of them are.
 * - Handlers cross forks automatically, so ordinary Kyoot handlers (using Clock.sleep, Random.next,
 *   Fail.fail, etc.) work identically under Sim.run and runPromise.
 */
export function run<A, S extends Row>(
  program: SimProgram<A, S>,
  options: RunOptions,
): SimResult<A, FailOf<S>> {
  return options.guard === false
    ? simulate(program, options)
    : guarded(() => simulate(program, options));
}

function simulate<A, S extends Row>(
  source: SimProgram<A, S>,
  options: RunOptions,
): SimResult<A, FailOf<S>> {
  const program = typeof source === "function" ? source() : source;
  const { seed, maxSteps = 100_000, strategy = random() } = options;
  const pick = strategy.chooser(seed);
  const choices: number[] = [];
  const ran: number[] = [];
  let preemptions = 0;
  let last: number | undefined;
  const chance = prng(seed ^ 0x5bd1e995);
  const trace: TraceEvent[] = [];
  const runnable: FiberState[] = [];
  const fibers: FiberState[] = [];
  let now = 0;
  let steps = 0;

  const log = (f: FiberState, what: string) =>
    trace.push({ time: now, fiber: f.handle.name, what });

  const spawn = (prog: AnyKyoot, parent?: FiberState, name?: string) => {
    const id = fibers.length;
    const machine = new Machine();
    machine.preempt = true;
    const f: FiberState = {
      handle: { id, name: name ?? (parent === undefined ? "main" : `#${id}`) },
      machine,
      program: prog,
      parent,
      children: new Set(),
      joiners: [],
      status: "runnable",
      next: { kind: "start" },
      interrupting: false,
      until: 0,
      waitingOn: undefined,
      exit: undefined,
    };
    fibers.push(f);
    parent?.children.add(f);
    runnable.push(f);
    return f;
  };

  const schedule = (f: FiberState, next: Next) => {
    f.next = next;
    f.status = "runnable";
    f.waitingOn = undefined;
    runnable.push(f);
  };

  const complete = (f: FiberState) => {
    f.status = "done";
    log(f, `done: ${showExit(f.exit!)}`);
    for (const j of f.joiners) {
      if (j.fiber.status === "joining" && j.fiber.waitingOn === f) {
        schedule(j.fiber, { kind: "resume", value: j.answer === "exit" ? f.exit : undefined });
      }
    }
    const parent = f.parent;
    if (parent === undefined) return;
    parent.children.delete(f);
    if (parent.status === "draining" && parent.children.size === 0) complete(parent);
  };

  // The body ended; children go first (structured concurrency), then the fiber completes.
  const finish = (f: FiberState, exit: Exit<unknown, unknown>) => {
    f.exit = f.interrupting ? INTERRUPTED : exit;
    if (f.children.size === 0) return complete(f);
    f.status = "draining";
    for (const child of f.children) requestInterrupt(child);
  };

  const requestInterrupt = (t: FiberState) => {
    if (t.interrupting || t.status === "done" || t.status === "draining") return;
    t.interrupting = true;
    if (t.next.kind === "start") {
      runnable.splice(runnable.indexOf(t), 1);
      finish(t, INTERRUPTED);
      return;
    }
    if (t.status === "running") {
      t.next = { kind: "cancel" };
      return;
    }
    if (t.status === "runnable") runnable.splice(runnable.indexOf(t), 1);
    schedule(t, { kind: "cancel" });
  };

  const join = (f: FiberState, target: FiberState, answer: "exit" | "void") => {
    if (target.status === "done") {
      return schedule(f, { kind: "resume", value: answer === "exit" ? target.exit : undefined });
    }
    f.status = "joining";
    f.waitingOn = target;
    target.joiners.push({ fiber: f, answer });
  };

  const fiberOf = (handle: Fiber<unknown, unknown> | undefined) => {
    const f = handle === undefined ? undefined : fibers[handle.id];
    if (f === undefined) throw new Error(`sim: not a fiber: ${show(handle)}`);
    return f;
  };

  const answer = (f: FiberState, key: string, payload: unknown) => {
    try {
      perform(f, key, payload);
    } catch (error) {
      schedule(f, { kind: "raise", error });
    }
  };

  const perform = (f: FiberState, key: string, payload: unknown) => {
    switch (key) {
      case "fiber/fork": {
        const req = payload as ForkRequest;
        const child = spawn(wrapHandlers(req.program, f.machine.snapshotHandlers()), f, req.name);
        log(f, `fork ${child.handle.name}`);
        return schedule(f, { kind: "resume", value: child.handle });
      }
      case "fiber/join": {
        const target = fiberOf(payload as Fiber<unknown, unknown>);
        log(f, `join ${target.handle.name}`);
        return join(f, target, "exit");
      }
      case "fiber/interrupt": {
        const target = payload === undefined ? f : fiberOf(payload as Fiber<unknown, unknown>);
        log(f, `interrupt ${target.handle.name}`);
        if (target === f) {
          requestInterrupt(f);
          return schedule(f, f.next);
        }
        requestInterrupt(target);
        return join(f, target, "void");
      }
      case "fiber/yield":
        return schedule(f, { kind: "resume", value: undefined });
      case "clock/sleep": {
        const ms = Math.max(0, payload as number);
        f.status = "sleeping";
        f.until = now + ms;
        f.next = { kind: "resume", value: undefined };
        return log(f, `sleep ${showTime(ms)}`);
      }
      case "clock/now":
        return schedule(f, { kind: "resume", value: now });
      case "random": {
        const x = chance();
        log(f, `random → ${x.toFixed(3)}`);
        return schedule(f, { kind: "resume", value: x });
      }
    }
    if (key === "async") {
      log(f, "async ✗");
      const error = new Error(
        `sim: promise interop (Async.fromPromise) can't run in a simulation (fiber ${f.handle.name}); handle the effect without promises`,
      );
      return schedule(f, { kind: "raise", error });
    }
    log(f, `unhandled ${key}`);
    const error = new Error(`sim: no handler for effect '${key}' in fiber ${f.handle.name}`);
    return schedule(f, { kind: "raise", error });
  };

  const advance = (f: FiberState) => {
    f.status = "running";
    const next = f.next;
    const m = f.machine;
    let outcome: Outcome;
    try {
      switch (next.kind) {
        case "start":
          outcome = m.start(Fail.run(f.program as Kyoot<unknown, Row>));
          break;
        case "continue":
          outcome = m.continue();
          break;
        case "resume":
          outcome = m.resume(next.value);
          break;
        case "raise":
          outcome = m.raise(next.error);
          break;
        case "cancel":
          outcome = m.cancel();
          break;
      }
    } catch (defect) {
      return finish(f, { ok: false, cause: { _tag: "Defect", defect } });
    }
    if (outcome === "done") return finish(f, m.value as Exit<unknown, unknown>);
    if (outcome === "preempt") {
      log(f, `${String(m.key)}${showPayload(m.payload)}`);
      return schedule(f, { kind: "continue" });
    }
    answer(f, String(m.key), m.payload);
  };

  const main = spawn(program as AnyKyoot);
  const result = (exit: SimExit<unknown, unknown>): SimResult<A, FailOf<S>> => ({
    seed,
    strategy: strategy.name,
    choices,
    schedule: ran,
    preemptions,
    exit: exit as SimExit<FailOf<S>, A>,
    trace,
    now,
    steps,
  });

  while (main.status !== "done") {
    if (runnable.length === 0) {
      const sleepers = fibers.filter((f) => f.status === "sleeping");
      if (sleepers.length === 0) {
        const blocked = fibers.filter((f) => f.status !== "done").map(describe);
        return result({ ok: false, cause: { _tag: "Deadlock", blocked } });
      }
      now = Math.min(...sleepers.map((f) => f.until));
      for (const f of sleepers) if (f.until <= now) schedule(f, f.next);
      continue;
    }
    if (++steps > maxSteps) return result({ ok: false, cause: { _tag: "StepLimit", steps } });
    const ids = runnable.map((r) => r.handle.id);
    const choice = pick(ids, choices.length);
    choices.push(choice);
    const chosen = ids[choice]!;
    if (last !== undefined && chosen !== last && ids.includes(last)) preemptions++;
    ran.push(chosen);
    last = chosen;
    const [f] = runnable.splice(choice, 1);
    advance(f!);
  }
  return result(main.exit!);
}

const describe = (f: FiberState): string => {
  const name = f.handle.name;
  switch (f.status) {
    case "joining":
      return `${name} waits for ${f.waitingOn!.handle.name}`;
    case "draining":
      return `${name} waits for its children ${[...f.children].map((c) => c.handle.name).join(", ")}`;
    default:
      return `${name} is ${f.status}`;
  }
};

export const showTime = (ms: number): string => {
  if (ms < 1_000) return `${ms}ms`;
  if (ms < 60_000) return `${+(ms / 1_000).toFixed(3)}s`;
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = +((ms % 60_000) / 1_000).toFixed(3);
  const ss = `${s < 10 ? "0" : ""}${s}s`;
  return h > 0 ? `${h}h${String(m).padStart(2, "0")}m${ss}` : `${m}m${ss}`;
};

const show = (v: unknown): string => {
  if (v instanceof Error) return v.message;
  if (typeof v === "object" && v !== null && "_tag" in v && Object.keys(v).length <= 2) {
    const rest = Object.entries(v).filter(([k]) => k !== "_tag");
    return rest.length === 0 ? String(v._tag) : `${String(v._tag)}(${show(rest[0]![1])})`;
  }
  const text = typeof v === "function" ? "<function>" : (JSON.stringify(v) ?? String(v));
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
};

const showPayload = (payload: unknown) => (payload === undefined ? "" : ` ${show(payload)}`);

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

// One line per event: virtual time (left out when it never moved), fiber, what it did. Consecutive
// events of one fiber show its name once (collapse: false repeats it).
export const format = (
  trace: ReadonlyArray<TraceEvent>,
  options: { readonly collapse?: boolean } = {},
): string => {
  const { collapse = true } = options;
  const width = Math.max(0, ...trace.map((e) => e.fiber.length));
  const timed = trace.some((e) => e.time > 0);
  const times = trace.map((e) => (timed ? showTime(e.time) : ""));
  const tw = Math.max(0, ...times.map((t) => t.length));
  return trace
    .map((e, i) => {
      const same = collapse && i > 0 && trace[i - 1]!.fiber === e.fiber;
      return `${timed ? `${times[i]!.padStart(tw)}  ` : ""}${(same ? "" : e.fiber).padEnd(width)}  ${e.what}`;
    })
    .join("\n");
};
