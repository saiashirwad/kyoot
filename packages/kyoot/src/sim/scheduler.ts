import { NOW_ID, SLEEP_ID, type NowOp, type SleepOp } from "../clock.ts";
import {
  FAIL_ID,
  nameOfKey,
  type AnyKyoot,
  type Kyoot,
  type OnlySubset,
  type Row,
} from "../core.ts";
import type { Exit, FailPayload, FailRow, Interrupted } from "../fail.ts";
import {
  FORK_ID,
  INTERRUPT_ID,
  JOIN_ID,
  YIELD_ID,
  type Fiber,
  type ForkOp,
  type ForkRequest,
  type InterruptOp,
  type JoinOp,
  type YieldOp,
} from "../kernel.ts";
import { wrapHandlers } from "../machine.ts";
import { RANDOM_ID, type RandomOp } from "../random.ts";
import { openSession, type Answer, type Session, type Turn } from "../session.ts";
import { show as jsonShow } from "../show.ts";
import { prng, random, type Strategy } from "./strategy.ts";

export type Stuck =
  | { readonly _tag: "Deadlock"; readonly blocked: ReadonlyArray<string> }
  | { readonly _tag: "StepLimit"; readonly steps: number };

export type SimExit<E, A> = Exit<E, A, Interrupted | Stuck>;

export interface TraceEvent {
  readonly time: number;
  readonly fiber: string;
  readonly what: string;
}

export type SimToken =
  | typeof FORK_ID
  | typeof JOIN_ID
  | typeof INTERRUPT_ID
  | typeof YIELD_ID
  | typeof SLEEP_ID
  | typeof NOW_ID
  | typeof RANDOM_ID
  | typeof FAIL_ID;

export type Simulable<S extends Row> = OnlySubset<S, { readonly _id: { readonly _id: SimToken } }>;

/** Row of ops the scheduler itself answers (fail is collected, not answered). */
export type SimOp =
  | ForkOp
  | JoinOp
  | InterruptOp
  | YieldOp
  | SleepOp
  | NowOp
  | RandomOp
  | FailRow<unknown>;

export type SimProgram<A, S extends Row> = Kyoot<A, S> & Simulable<S>;

export interface RunOptions {
  readonly seed: number;

  readonly strategy?: Strategy;

  readonly maxSteps?: number;
}

export interface SimResult<A, E> {
  readonly seed: number;
  readonly strategy: string;

  readonly choices: ReadonlyArray<number>;

  readonly schedule: ReadonlyArray<number>;
  readonly preemptions: number;
  readonly exit: SimExit<E, A>;
  readonly trace: ReadonlyArray<TraceEvent>;
  readonly now: number;
  readonly steps: number;
}

export type FailOf<S extends Row> = FailPayload<S>;

type Status = "runnable" | "running" | "sleeping" | "joining" | "draining" | "done";

interface FiberState {
  readonly handle: Fiber<unknown, unknown>;
  readonly session: Session<Exit<unknown, unknown, Interrupted>>;
  readonly parent: FiberState | undefined;
  readonly children: Set<FiberState>;
  readonly joiners: Array<{ readonly fiber: FiberState; readonly answer: "exit" | "void" }>;
  status: Status;
  next: Answer | { readonly kind: "start" };
  interrupting: boolean;
  until: number;
  waitingOn: FiberState | undefined;
  exit: Exit<unknown, unknown, Interrupted> | undefined;
}

const INTERRUPTED: Exit<never, never, Interrupted> = { ok: false, cause: { _tag: "Interrupted" } };

export function run<A, S extends Row>(
  program: SimProgram<A, S>,
  options: RunOptions,
): SimResult<A, FailOf<S>> {
  return simulate(program, options);
}

function simulate<A, S extends Row>(
  program: SimProgram<A, S>,
  options: RunOptions,
): SimResult<A, FailOf<S>> {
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
    const session = openSession(prog, {
      preempt: true,
      collectExit: true,
    }) as Session<Exit<unknown, unknown, Interrupted>>;
    const f: FiberState = {
      handle: { id, name: name ?? (parent === undefined ? "main" : `#${id}`) },
      session,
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

  const schedule = (f: FiberState, next: Answer | { readonly kind: "start" }) => {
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

  const finish = (f: FiberState, exit: Exit<unknown, unknown, Interrupted>) => {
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

  const answer = (f: FiberState, key: PropertyKey, payload: unknown) => {
    try {
      perform(f, key, payload);
    } catch (error) {
      schedule(f, { kind: "raise", error });
    }
  };

  const perform = (f: FiberState, key: PropertyKey, payload: unknown) => {
    switch (key) {
      case FORK_ID: {
        const req = payload as ForkRequest;
        const child = spawn(wrapHandlers(req.program, f.session.handlers()), f, req.name);
        log(f, `fork ${child.handle.name}`);
        return schedule(f, { kind: "resume", value: child.handle });
      }
      case JOIN_ID: {
        const target = fiberOf(payload as Fiber<unknown, unknown>);
        log(f, `join ${target.handle.name}`);
        return join(f, target, "exit");
      }
      case INTERRUPT_ID: {
        const target = payload === undefined ? f : fiberOf(payload as Fiber<unknown, unknown>);
        log(f, `interrupt ${target.handle.name}`);
        if (target === f) {
          requestInterrupt(f);
          return schedule(f, f.next);
        }
        requestInterrupt(target);
        return join(f, target, "void");
      }
      case YIELD_ID:
        return schedule(f, { kind: "resume", value: undefined });
      case SLEEP_ID: {
        const ms = Math.max(0, payload as number);
        f.status = "sleeping";
        f.until = now + ms;
        f.next = { kind: "resume", value: undefined };
        return log(f, `sleep ${showTime(ms)}`);
      }
      case NOW_ID:
        return schedule(f, { kind: "resume", value: now });
      case RANDOM_ID: {
        const x = chance();
        log(f, `random → ${x.toFixed(3)}`);
        return schedule(f, { kind: "resume", value: x });
      }
    }
    log(f, `unhandled ${nameOfKey(key)}`);
    const error = new Error(
      `sim: no handler for effect '${nameOfKey(key)}' in fiber ${f.handle.name}`,
    );
    return schedule(f, { kind: "raise", error });
  };

  const advance = (f: FiberState) => {
    f.status = "running";
    const next = f.next;
    let t: Turn<Exit<unknown, unknown, Interrupted>>;
    try {
      t = next.kind === "start" ? f.session.start() : f.session.turn(next);
    } catch (defect) {
      return finish(f, { ok: false, cause: { _tag: "Defect", defect } });
    }
    if (t.outcome === "done") return finish(f, t.value);
    if (t.outcome === "preempted") {
      log(f, `${nameOfKey(t.key)}${t.payload === undefined ? "" : ` ${show(t.payload)}`}`);
      return schedule(f, { kind: "continue" });
    }
    if (t.outcome === "yielded") return schedule(f, { kind: "continue" });
    answer(f, t.key, t.payload);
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
        const blocked = fibers
          .filter((f) => f.status !== "done")
          .map((f) =>
            f.status === "joining"
              ? `${f.handle.name} waits for ${f.waitingOn!.handle.name}`
              : f.status === "draining"
                ? `${f.handle.name} waits for its children ${[...f.children].map((c) => c.handle.name).join(", ")}`
                : `${f.handle.name} is ${f.status}`,
          );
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
  const text = typeof v === "function" ? "<function>" : jsonShow(v);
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
