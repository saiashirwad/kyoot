import {
  perform,
  Program,
  Raise,
  raise,
  succeed,
  type AnyKyoot,
  type Handlers,
} from "./program.ts";
import { FAIL, type Op } from "./row.ts";

export type Turn<A = unknown> =
  | { readonly outcome: "done"; readonly value: A }
  | { readonly outcome: "threw"; readonly error: unknown }
  | { readonly outcome: "suspended"; readonly key: string; readonly payload: unknown }
  | { readonly outcome: "preempted"; readonly key: string; readonly payload: unknown };

export type MachineOps =
  | Op<"fiber/leave", { readonly scope: Scope; readonly then: unknown }, never>
  | Op<"fiber/close", Scope, void>;

export interface Exit {
  readonly index: number;
  readonly then: unknown;
  readonly scope?: Scope | undefined;
  /**
   * Set for a cancel. Otherwise the cleanup on the way has the last word, like a `finally` does. It
   * can throw, fail or take another exit, and then that is what happens in place of this.
   */
  readonly final?: boolean;
}

export const CANCEL: Exit = { index: 0, then: succeed(undefined), final: true };

export interface Place {
  readonly scopes: ReadonlyArray<Scope>;
  readonly cleanup: CleaningUp | undefined;
}

export interface Frame {
  value?(value: unknown, m: Machine): unknown;
  error?(error: unknown, m: Machine): unknown;
  readonly cancel?: (m: Machine) => unknown;
  leave?(m: Machine): void;
}

export class Scope implements Frame {
  readonly handlers: Handlers;
  readonly origin: Scope | undefined;
  readonly index: number;
  readonly outer: Scope | undefined;
  forked = false;

  constructor(handlers: Handlers, origin: Scope | undefined, m: Machine) {
    this.handlers = handlers;
    this.origin = origin;
    this.index = m.stack.length;
    this.outer = m.scope;
  }

  exit(then: unknown): Exit {
    return { index: this.index, then, scope: this.origin };
  }

  leave(m: Machine): void {
    m.scope = this.outer;
  }
}

export class Waiting implements Frame {
  readonly answers: Scope;
  readonly index: number;
  readonly scope: Scope | undefined;

  constructor(answers: Scope, m: Machine) {
    this.answers = answers;
    this.index = m.stack.length;
    this.scope = m.scope;
  }

  leave(m: Machine): void {
    m.scope = this.scope;
  }

  value(value: unknown, m: Machine): unknown {
    return m.unwind(this.answers.exit(succeed(value)));
  }

  error(error: unknown, m: Machine): unknown {
    return m.unwind(this.answers.exit(raise(error)));
  }
}

export class CleaningUp implements Frame {
  exit: Exit;
  readonly index: number;
  readonly outer: CleaningUp | undefined;

  constructor(exit: Exit, m: Machine) {
    this.exit = exit;
    this.index = m.stack.length;
    this.outer = m.cleanup;
  }

  leave(m: Machine): void {
    m.cleanup = this.outer;
  }

  value(_: unknown, m: Machine): unknown {
    return m.unwind(this.exit);
  }

  error(error: unknown, m: Machine): unknown {
    return this.exit.final ? m.unwind({ ...this.exit, then: raise(error) }) : raise(error);
  }
}

/**
 * Runs one program, up to the next point where a driver has a say. What the program does after that
 * is in here and nowhere else. A way out is on the stack from the moment it is chosen, so whatever
 * happens before the program's next turn can't undo it.
 */
export class Machine<A = unknown> implements Disposable {
  readonly stack: Frame[] = [];
  scope: Scope | undefined;
  cleanup: CleaningUp | undefined;
  cancelled = false;
  turn: Turn<A> | undefined;
  private current: Program;
  private readonly preempt: boolean;
  private pastOp = false;

  constructor(program: AnyKyoot, options: { readonly preempt?: boolean } = {}) {
    this.current = program as unknown as Program;
    this.preempt = options.preempt ?? false;
  }

  go(): Turn<A> {
    this.pastOp = this.turn?.outcome === "preempted";
    return this.run();
  }

  put(program: unknown): void {
    this.turn = undefined;
    this.current = program as Program;
  }

  resume(program: unknown): Turn<A> {
    this.put(program);
    return this.go();
  }

  cancel(): Turn<A> {
    return this.resume(new Program((m) => m.unwind(CANCEL)));
  }

  interrupt(): boolean {
    const over = this.turn?.outcome === "done" || this.turn?.outcome === "threw";
    if (this.cancelled || over) return false;
    this.cancelled = true;
    return this.sendTo(CANCEL);
  }

  sendTo(exit: Exit, place?: Place): boolean {
    let busy: CleaningUp | undefined;
    for (let c = this.cleanup; c && c !== place?.cleanup && c.index >= exit.index; c = c.outer) {
      busy = c;
    }
    if (busy === undefined) {
      this.startCleanup(exit);
      this.put(succeed(undefined));
      return true;
    }
    if (exit.final || exit.index < busy.exit.index) {
      // An error that it is on its way out with is not lost.
      const { then } = busy.exit;
      busy.exit = then instanceof Raise ? { ...exit, then } : exit;
    }
    return false;
  }

  [Symbol.dispose](): void {
    let turn = this.cancel();
    while (turn.outcome !== "done" && turn.outcome !== "threw") turn = this.cancel();
    if (turn.outcome === "threw") throw turn.error;
  }

  fork(): Place {
    const scopes: Scope[] = [];
    for (let scope = this.scope; scope !== undefined; scope = scope.outer) {
      scope.forked = true;
      if (!(FAIL in scope.handlers)) scopes.push(scope);
    }
    return { scopes, cleanup: this.cleanup };
  }

  has(frame: Scope | Waiting): boolean {
    return this.stack[frame.index] === frame;
  }

  finish(value: unknown): unknown {
    for (let frame = this.pop(); frame !== undefined; frame = this.pop()) {
      if (frame.value !== undefined) return frame.value(value, this);
    }
    return this.stop({ outcome: "done", value: value as A });
  }

  fail(error: unknown): unknown {
    for (let frame = this.pop(); frame !== undefined; frame = this.pop()) {
      if (frame.error !== undefined) return frame.error(error, this);
    }
    return this.stop({ outcome: "threw", error });
  }

  enter(handlers: Handlers, origin?: Scope): Scope {
    this.scope = new Scope(handlers, origin, this);
    this.stack.push(this.scope);
    return this.scope;
  }

  perform(key: string, payload: unknown): unknown {
    let scope = this.scope;
    while (scope !== undefined && scope.handlers[key] === undefined) scope = scope.outer;
    if (scope === undefined) return this.stop({ outcome: "suspended", key, payload });
    if (this.preempt && !this.pastOp && key !== FAIL) {
      return this.stop({ outcome: "preempted", key, payload });
    }
    const op = new Waiting(scope, this);
    this.stack.push(op);
    this.scope = scope.outer;
    return scope.handlers[key]!(payload, op);
  }

  answer(op: Waiting, program: unknown): unknown {
    if (!this.has(op)) throw new Error("resume used outside the operation it answers");
    // What the handler itself still had to do is abandoned first, and then this comes round again.
    if (this.stack.length > op.index + 1) {
      return this.unwind({ index: op.index + 1, then: this.current });
    }
    this.pop();
    return program;
  }

  cleanUp(cleanup: (m: Machine) => unknown, exit: Exit): unknown {
    this.startCleanup(exit);
    return cleanup(this);
  }

  unwind(exit: Exit): unknown {
    while (this.stack.length > exit.index) {
      const frame = this.pop()!;
      if (frame.cancel !== undefined) return this.cleanUp(frame.cancel, exit);
      // A cancelled program is over, wherever its cleanup goes. That can only make it throw.
      if (frame instanceof CleaningUp && frame.exit.final) {
        exit = exit.then instanceof Raise ? { ...frame.exit, then: exit.then } : frame.exit;
      }
    }
    const { scope, then } = exit;
    return scope === undefined ? then : perform("fiber/leave", { scope, then });
  }

  recover(value: unknown): unknown {
    const { exit } = this.pop() as CleaningUp;
    return exit.final ? this.unwind(exit) : succeed(value);
  }

  /** Stops the fiber. If it is on its way out, then only the cleanup stops, and it goes on with that. */
  halt(): unknown {
    let leaving = this.cleanup;
    while (leaving?.exit.index === Infinity) leaving = leaving.outer;
    if (leaving !== undefined) return this.unwind(leaving.exit);
    // The driver hears about it, but by then it is already on its way out.
    this.cancelled = true;
    this.startCleanup(CANCEL);
    return perform("fiber/stop", undefined);
  }

  private startCleanup(exit: Exit): void {
    this.cleanup = new CleaningUp(exit, this);
    this.stack.push(this.cleanup);
  }

  private pop(): Frame | undefined {
    const frame = this.stack.pop();
    frame?.leave?.(this);
    return frame;
  }

  private stop(turn: Turn<A>): unknown {
    this.turn = turn;
    return this.current;
  }

  private run(): Turn<A> {
    this.turn = undefined;
    while (this.turn === undefined) {
      try {
        const next = this.current.start(this);
        if (!(next instanceof Program)) {
          throw new TypeError(`expected a Kyoot program, got ${String(next)}`);
        }
        this.current = next;
      } catch (error) {
        this.current = raise(error) as unknown as Program;
      }
      this.pastOp = false;
    }
    return this.turn;
  }
}
