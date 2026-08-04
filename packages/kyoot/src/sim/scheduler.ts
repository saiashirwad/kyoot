import type { Clock } from "../clock.ts";
import type { OpsOf } from "../effect.ts";
import * as Fail from "../fail.ts";
import type { Exit, Interrupted } from "../fail.ts";
import type { Fiber, FiberExit, FiberOps } from "../fiber.ts";
import { CANCEL, Machine, type MachineOps, type Place, type Scope, type Turn } from "../machine.ts";
import { install, Raise, raise, succeed, type AnyKyoot, type Kyoot } from "../program.ts";
import type { Random } from "../random.ts";
import type { FailOp, FailureOf, Only, Row } from "../row.ts";
import { show, showExit, showTime } from "./format.ts";
import { prng, random, type Strategy } from "./strategy.ts";

/** What the simulator answers itself. A program has to handle everything else. */
export type SimOps = OpsOf<typeof FiberOps> | OpsOf<typeof Clock> | OpsOf<typeof Random>;

export type SimProgram<A, S extends Row> = Kyoot<A, S> & Only<S, SimOps | FailOp<unknown>>;

export interface RunOptions {
  readonly seed: number;
  readonly strategy?: Strategy;
  readonly maxSteps?: number;
}

export type Stuck =
  | { readonly _tag: "Deadlock"; readonly blocked: ReadonlyArray<string> }
  | { readonly _tag: "StepLimit"; readonly steps: number };

export type SimExit<A, E> = Exit<A, E, Interrupted | Stuck>;

export interface TraceEvent {
  readonly time: number;
  readonly fiber: string;
  readonly what: string;
}

export interface SimResult<A, E> {
  readonly seed: number;
  /** Which fiber got each turn, by id. `Sim.replay` takes this. */
  readonly schedule: ReadonlyArray<number>;
  /** How often another fiber got the turn although the last one could have gone on. */
  readonly preemptions: number;
  readonly exit: SimExit<A, E>;
  readonly trace: ReadonlyArray<TraceEvent>;
  /** The time at the end. */
  readonly now: number;
}

interface FiberState {
  readonly handle: Fiber<unknown, unknown>;
  readonly machine: Machine<Exit<unknown, unknown>>;
  readonly parent: FiberState | undefined;
  /** Where its parent forked it. */
  readonly place: Place;
  readonly children: FiberState[];
  /** What it does with its next turn. */
  next: () => Turn<Exit<unknown, unknown>>;
  /** When it wakes up, if it is asleep. */
  until: number | undefined;
  /** The fibers it waits for, if any. One of them ending may be what it needs. */
  waiting: { readonly on: ReadonlyArray<FiberState>; readonly check: () => void } | undefined;
  /** It was interrupted, or has nothing left to interrupt. */
  stopping: boolean;
  exit: FiberExit | undefined;
}

const INTERRUPTED: FiberExit = { ok: false, cause: { _tag: "Interrupted" } };

const hasEnded = (f: FiberState) => f.exit !== undefined;
const namesOf = (fibers: ReadonlyArray<FiberState>) => fibers.map((f) => f.handle.name).join(", ");

/** Runs a program on virtual time. The strategy chooses which fiber gets each turn. */
export function run<A, S extends Row>(
  program: SimProgram<A, S>,
  { seed, maxSteps = 100_000, strategy = random }: RunOptions,
): SimResult<A, FailureOf<S>> {
  const pick = strategy(seed);
  const chance = prng(seed ^ 0x5bd1e995);
  const fibers: FiberState[] = [];
  const runnable = new Set<FiberState>();
  const ended: FiberState[] = [];
  const schedule: number[] = [];
  const trace: TraceEvent[] = [];
  let preemptions = 0;
  let now = 0;

  const log = (f: FiberState, what: string) =>
    trace.push({ time: now, fiber: f.handle.name, what });

  /** Puts `f` in line for a turn, whatever it was waiting for. */
  const enqueue = (f: FiberState, next: FiberState["next"]) => {
    f.next = next;
    f.until = undefined;
    f.waiting = undefined;
    runnable.add(f);
  };

  const resume = (f: FiberState, value: unknown) =>
    enqueue(f, () => f.machine.resume(succeed(value)));

  const spawn = (
    program: AnyKyoot,
    name: string,
    parent?: FiberState,
    place: Place = { scopes: [], cleanup: undefined },
  ): FiberState => {
    const inherit = (k: AnyKyoot, scope: Scope) => install(scope.handlers, scope)(k);
    const body = place.scopes.reduce(inherit, Fail.run(program));
    const machine = new Machine<Exit<unknown, unknown>>(body, { preempt: true });
    const f: FiberState = {
      handle: { id: fibers.length, name },
      machine,
      parent,
      place,
      children: [],
      next: () => machine.go(),
      until: undefined,
      waiting: undefined,
      stopping: false,
      exit: undefined,
    };
    fibers.push(f);
    runnable.add(f);
    return f;
  };

  /** Has `f` wait for other fibers until `ready` holds, and then does `then`. */
  const wait = (
    f: FiberState,
    on: ReadonlyArray<FiberState>,
    ready: () => boolean,
    then: () => void,
  ) => {
    const check = () => {
      if (!ready()) return;
      f.waiting = undefined;
      then();
    };
    f.waiting = { on, check };
    check();
  };

  /** Has `f` interrupt fibers, wait until they have ended, and then do `then`. */
  const stop = (f: FiberState, targets: ReadonlyArray<FiberState>, then: () => void) => {
    // It can't wait for its own end. If it is cleaning up, it carries on with that.
    const others = targets.filter((other) => other !== f);
    wait(f, others, () => others.every(hasEnded), then);
    for (const target of targets) {
      if (target.stopping) continue;
      target.stopping = true;
      if (target.machine.sendTo(CANCEL)) resume(target, undefined);
    }
  };

  /** Ends `f`, once the fibers it leaves behind have been stopped. */
  const finish = (f: FiberState, exit: () => FiberExit) => {
    f.stopping = true;
    stop(f, f.children, () => {
      f.exit = exit();
      ended.push(f);
      log(f, `done: ${showExit(f.exit)}`);
      for (const other of fibers) if (other.waiting?.on.includes(f)) other.waiting.check();
    });
  };

  const stateOf = (handle: Fiber<unknown, unknown>) => {
    const f = fibers[handle?.id];
    if (f === undefined || f.handle !== handle) {
      throw new Error(`sim: not a fiber of this run: ${show(handle)}`);
    }
    return f;
  };

  const answer = (f: FiberState, { key, payload }: SimOps | MachineOps) => {
    switch (key) {
      case "fiber/fork": {
        const name = payload.name ?? `#${fibers.length}`;
        const child = spawn(payload.program, name, f, f.machine.fork());
        f.children.push(child);
        log(f, `fork ${child.handle.name}`);
        return resume(f, child.handle);
      }
      case "fiber/first": {
        const on = payload.map(stateOf);
        log(f, `wait for ${namesOf(on)}`);
        const first = () => ended.find((other) => on.includes(other));
        const found = () => resume(f, [first()!.handle, first()!.exit]);
        return wait(f, on, () => first() !== undefined, found);
      }
      case "fiber/interrupt": {
        const on = payload.map(stateOf);
        log(f, `interrupt ${namesOf(on)}`);
        return stop(f, on, () => resume(f, undefined));
      }
      case "fiber/close": {
        const inside = f.children.filter((child) => child.place.scopes.includes(payload));
        return stop(f, inside, () => resume(f, undefined));
      }
      case "fiber/leave": {
        const { scope, then } = payload;
        const parent = f.parent!;
        log(f, `end ${parent.handle.name}`);
        return finish(f, () => {
          // If that program is over by now, then this is all that is left for an error to end.
          if (!parent.machine.has(scope)) {
            return then instanceof Raise ? Fail.Exit.defect(then.error) : INTERRUPTED;
          }
          if (parent.machine.sendTo(scope.exit(then), f.place)) resume(parent, undefined);
          return INTERRUPTED;
        });
      }
      case "fiber/stop":
        f.stopping = true;
        return enqueue(f, () => f.machine.cancel());
      case "fiber/yieldNow":
        return resume(f, undefined);
      case "clock/sleep": {
        // NaN would never come due, and the clock would look for the next sleeper forever.
        const ms = Math.max(0, payload) || 0;
        log(f, `sleep ${showTime(ms)}`);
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
      default:
        log(f, `unhandled ${key as string}`);
        throw new Error(`sim: no handler for effect '${key as string}' in fiber ${f.handle.name}`);
    }
  };

  const advance = (f: FiberState) => {
    runnable.delete(f);
    const turn = f.next();
    switch (turn.outcome) {
      case "done": {
        const exit = f.stopping ? INTERRUPTED : turn.value;
        return finish(f, () => exit);
      }
      case "threw":
        return finish(f, () => Fail.Exit.defect(turn.error));
      case "preempted": {
        const { key, payload } = turn;
        return enqueue(f, () => {
          // Logged when it runs: until then, other fibers go first, or this one is interrupted.
          log(f, payload === undefined ? key : `${key} ${show(payload)}`);
          return f.machine.go();
        });
      }
      case "suspended":
        try {
          return answer(f, turn as unknown as SimOps | MachineOps);
        } catch (error) {
          return enqueue(f, () => f.machine.resume(raise(error)));
        }
    }
  };

  /** Moves time on to when the next sleeper wakes up. False if everyone waits for someone else. */
  const wake = () => {
    const times = fibers.flatMap((f) => f.until ?? []);
    if (times.length === 0) return false;
    now = Math.min(...times);
    for (const f of fibers) if (f.until !== undefined && f.until <= now) resume(f, undefined);
    return true;
  };

  const main = spawn(program as AnyKyoot, "main");
  let last: number | undefined;
  let stuck: Stuck | undefined;
  while (main.exit === undefined && stuck === undefined) {
    if (runnable.size === 0 && !wake()) {
      const blocked = fibers.flatMap((f) => {
        if (f.waiting === undefined) return [];
        const on = f.waiting.on.filter((other) => !hasEnded(other));
        return `${f.handle.name} waits for ${namesOf(on)}`;
      });
      stuck = { _tag: "Deadlock", blocked };
    } else if (schedule.length === maxSteps) {
      stuck = { _tag: "StepLimit", steps: maxSteps };
    } else {
      const ids = [...runnable].map((f) => f.handle.id);
      const id = pick(ids, schedule.length);
      if (last !== undefined && id !== last && ids.includes(last)) preemptions++;
      last = id;
      schedule.push(id);
      advance(fibers[id]!);
    }
  }
  const exit = stuck === undefined ? main.exit : { ok: false, cause: stuck };
  return { seed, schedule, preemptions, exit: exit as SimExit<A, FailureOf<S>>, trace, now };
}
