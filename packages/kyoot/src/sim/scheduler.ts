import type { Clock } from "../clock.ts";
import {
  install,
  raise,
  succeed,
  type AnyKyoot,
  type FailOp,
  type FailureOf,
  type Kyoot,
  type Only,
  type OpsOf,
  type Row,
} from "../core.ts";
import * as Fail from "../fail.ts";
import type { Exit, Interrupted } from "../fail.ts";
import type { Fiber, FiberOps } from "../fiber.ts";
import { Machine, type Turn } from "../machine.ts";
import type { Random } from "../random.ts";
import { show, showExit, showTime } from "./format.ts";
import { prng, random, type Strategy } from "./strategy.ts";

export type Stuck =
  | { readonly _tag: "Deadlock"; readonly blocked: ReadonlyArray<string> }
  | { readonly _tag: "StepLimit"; readonly steps: number };

export type SimExit<A, E> = Exit<A, E, Interrupted | Stuck>;

export interface TraceEvent {
  readonly time: number;
  readonly fiber: string;
  readonly what: string;
}

/** What the simulator answers itself. A program has to handle everything else. */
export type SimOps = OpsOf<typeof FiberOps> | OpsOf<typeof Clock> | OpsOf<typeof Random>;

export type SimProgram<A, S extends Row> = Kyoot<A, S> & Only<S, SimOps | FailOp<unknown>>;

export interface RunOptions {
  readonly seed: number;
  readonly strategy?: Strategy;
  readonly maxSteps?: number;
}

export interface SimResult<A, E> {
  readonly seed: number;
  readonly strategy: string;
  /** Which of the runnable fibers got each turn, by position. `Sim.replay` takes these. */
  readonly choices: ReadonlyArray<number>;
  /** The same, by the id of the fiber. */
  readonly schedule: ReadonlyArray<number>;
  /** How often another fiber got the turn although the last one could have gone on. */
  readonly preemptions: number;
  readonly exit: SimExit<A, E>;
  readonly trace: ReadonlyArray<TraceEvent>;
  readonly now: number;
  readonly steps: number;
}

type FiberExit = Exit<unknown, unknown, Interrupted>;

interface FiberState {
  readonly handle: Fiber<unknown, unknown>;
  readonly machine: Machine<Exit<unknown, unknown>>;
  readonly parent: FiberState | undefined;
  readonly children: Set<FiberState>;
  /** The fibers waiting for this one to end, and what each makes of its exit. */
  readonly joiners: Map<FiberState, (exit: FiberExit) => unknown>;
  status: "runnable" | "running" | "sleeping" | "joining" | "draining" | "done";
  /** What it does when it gets a turn. */
  next: () => Turn<Exit<unknown, unknown>>;
  interrupting: boolean;
  until: number;
  waitingOn: FiberState | undefined;
  exit: FiberExit | undefined;
}

const INTERRUPTED: FiberExit = { ok: false, cause: { _tag: "Interrupted" } };

/** Runs a program on virtual time, with the strategy choosing which fiber gets each turn. */
export function run<A, S extends Row>(
  program: SimProgram<A, S>,
  { seed, maxSteps = 100_000, strategy = random() }: RunOptions,
): SimResult<A, FailureOf<S>> {
  const pick = strategy.chooser(seed);
  const chance = prng(seed ^ 0x5bd1e995);
  const choices: number[] = [];
  const turns: number[] = [];
  const trace: TraceEvent[] = [];
  const fibers: FiberState[] = [];
  const runnable: FiberState[] = [];
  let preemptions = 0;
  let steps = 0;
  let now = 0;

  const log = (f: FiberState, what: string) =>
    trace.push({ time: now, fiber: f.handle.name, what });

  const schedule = (f: FiberState, next: FiberState["next"]) => {
    f.next = next;
    f.status = "runnable";
    f.waitingOn = undefined;
    runnable.push(f);
  };

  const resume = (f: FiberState, value: unknown) =>
    schedule(f, () => f.machine.resume(succeed(value)));

  const spawn = (body: AnyKyoot, parent?: FiberState, name?: string): FiberState => {
    const id = fibers.length;
    const machine = new Machine<Exit<unknown, unknown>>(Fail.run(body), { preempt: true });
    const f: FiberState = {
      handle: { id, name: name ?? (parent === undefined ? "main" : `#${id}`) },
      machine,
      parent,
      children: new Set(),
      joiners: new Map(),
      status: "runnable",
      next: () => machine.go(),
      interrupting: false,
      until: 0,
      waitingOn: undefined,
      exit: undefined,
    };
    fibers.push(f);
    runnable.push(f);
    parent?.children.add(f);
    return f;
  };

  const complete = (f: FiberState, exit: FiberExit) => {
    f.status = "done";
    log(f, `done: ${showExit(exit)}`);
    for (const [joiner, answer] of f.joiners) {
      if (joiner.waitingOn === f) resume(joiner, answer(exit));
    }
    const { parent } = f;
    parent?.children.delete(f);
    if (parent?.status === "draining" && parent.children.size === 0) complete(parent, parent.exit!);
  };

  /** Ends a fiber, once the fibers it leaves running have been interrupted. */
  const finish = (f: FiberState, exit: FiberExit) => {
    f.exit = exit;
    if (f.children.size === 0) return complete(f, exit);
    f.status = "draining";
    for (const child of f.children) requestInterrupt(child);
  };

  const requestInterrupt = (f: FiberState) => {
    if (f.interrupting || f.status === "done" || f.status === "draining") return;
    f.interrupting = true;
    if (f.machine.cancelAfterCleanup()) return;
    if (f.status === "runnable") runnable.splice(runnable.indexOf(f), 1);
    schedule(f, () => f.machine.cancel());
  };

  /** Has `f` wait until `target` is done, and resumes it with what `answer` makes of the exit. */
  const join = (f: FiberState, target: FiberState, answer: (exit: FiberExit) => unknown) => {
    if (target.status === "done") return resume(f, answer(target.exit!));
    f.status = "joining";
    f.waitingOn = target;
    target.joiners.set(f, answer);
  };

  const fiberOf = (handle: Fiber<unknown, unknown>) => {
    const f = fibers[handle?.id];
    if (f === undefined) throw new Error(`sim: not a fiber: ${show(handle)}`);
    return f;
  };

  const answer = (f: FiberState, { key, payload }: SimOps) => {
    switch (key) {
      case "fiber/fork": {
        const inherited = f.machine.inherited();
        const body = inherited.reduce((k, handlers) => install(handlers)(k), payload.program);
        const child = spawn(body, f, payload.name);
        log(f, `fork ${child.handle.name}`);
        return resume(f, child.handle);
      }
      case "fiber/join": {
        const target = fiberOf(payload);
        log(f, `join ${target.handle.name}`);
        return join(f, target, (exit) => exit);
      }
      case "fiber/interrupt": {
        const target = fiberOf(payload);
        log(f, `interrupt ${target.handle.name}`);
        requestInterrupt(target);
        if (target !== f) return join(f, target, () => undefined);
        // It can't wait for its own end. If it is cleaning up, it carries on with that.
        if (f.status === "running") resume(f, undefined);
        return;
      }
      case "fiber/stop":
        f.interrupting = true;
        return schedule(f, () => f.machine.cancel());
      case "fiber/yieldNow":
        return resume(f, undefined);
      case "clock/sleep": {
        // NaN would never come due, and the clock would look for the next sleeper forever.
        const ms = Math.max(0, payload) || 0;
        log(f, `sleep ${showTime(ms)}`);
        f.status = "sleeping";
        f.until = now + ms;
        return;
      }
      case "clock/now":
        return resume(f, now);
      case "random/next": {
        const x = chance();
        log(f, `random → ${x.toFixed(3)}`);
        return resume(f, x);
      }
      default: {
        const unhandled: { readonly key: string } = { key };
        log(f, `unhandled ${unhandled.key}`);
        throw new Error(`sim: no handler for effect '${unhandled.key}' in fiber ${f.handle.name}`);
      }
    }
  };

  const advance = (f: FiberState) => {
    f.status = "running";
    let turn: Turn<Exit<unknown, unknown>>;
    try {
      turn = f.next();
    } catch (defect) {
      return finish(f, Fail.Exit.defect(defect));
    }
    switch (turn.outcome) {
      case "done":
        return finish(f, f.interrupting ? INTERRUPTED : turn.value);
      case "preempted": {
        const { key, payload } = turn;
        return schedule(f, () => {
          // Logged when it runs: until then, other fibers go first, or this one is interrupted.
          log(f, payload === undefined ? key : `${key} ${show(payload)}`);
          return f.machine.go();
        });
      }
      case "suspended":
        try {
          return answer(f, turn as unknown as SimOps);
        } catch (error) {
          return schedule(f, () => f.machine.resume(raise(error)));
        }
    }
  };

  /** Moves time on to when the next sleeper wakes up. False if there is none. */
  const wakeNext = () => {
    const sleepers = fibers.filter((f) => f.status === "sleeping");
    if (sleepers.length === 0) return false;
    now = Math.min(...sleepers.map((f) => f.until));
    for (const f of sleepers) if (f.until <= now) resume(f, undefined);
    return true;
  };

  const blocked = (f: FiberState) => {
    const names = [...(f.waitingOn === undefined ? f.children : [f.waitingOn])].map(
      (other) => other.handle.name,
    );
    return `${f.handle.name} waits for ${f.waitingOn === undefined ? "its children " : ""}${names.join(", ")}`;
  };

  const main = spawn(program as AnyKyoot);
  let last: FiberState | undefined;
  let stuck: Stuck | undefined;
  while (main.status !== "done" && stuck === undefined) {
    if (runnable.length === 0) {
      if (wakeNext()) continue;
      const waiting = fibers.filter((f) => f.status !== "done");
      stuck = { _tag: "Deadlock", blocked: waiting.map(blocked) };
    } else if (++steps > maxSteps) {
      stuck = { _tag: "StepLimit", steps };
    } else {
      const ids = runnable.map((f) => f.handle.id);
      const choice = pick(ids, choices.length);
      const f = runnable[choice]!;
      if (last !== undefined && f !== last && runnable.includes(last)) preemptions++;
      last = f;
      choices.push(choice);
      turns.push(f.handle.id);
      runnable.splice(choice, 1);
      advance(f);
    }
  }
  const exit = stuck === undefined ? main.exit! : ({ ok: false, cause: stuck } as const);
  return {
    seed,
    strategy: strategy.name,
    choices,
    schedule: turns,
    preemptions,
    exit: exit as SimExit<A, FailureOf<S>>,
    trace,
    now,
    steps,
  };
}
