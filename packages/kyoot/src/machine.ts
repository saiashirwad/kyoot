import { Program, Raise, raise, succeed, type AnyKyoot, type Handlers } from "./program.ts";
import { FAIL } from "./row.ts";

/** Where a machine stopped. */
export type Turn<A = unknown> =
  | { readonly outcome: "done"; readonly value: A }
  | { readonly outcome: "threw"; readonly error: unknown }
  /** At an op that no handler answers, so the driver has to. */
  | { readonly outcome: "suspended"; readonly key: string; readonly payload: unknown }
  /** In front of an op that a handler is about to answer. Only with `preempt`. */
  | { readonly outcome: "preempted"; readonly key: string; readonly payload: unknown };

/** What happens when the program running above this on the stack is over. */
export interface Frame {
  /** It ended with a value. Returns the program to go on with. Without this, the value passes by. */
  value?(value: unknown, m: Machine): unknown;
  /** It threw. Without this, the error passes by. */
  error?(error: unknown, m: Machine): unknown;
  /** It was abandoned. Returns the program that cleans up after it. */
  readonly cancel?: (m: Machine) => unknown;
  /** Called before any of these, to bring back the handlers that were in reach. */
  leave?(m: Machine): void;
}

/** A handler in reach of the code that is running, and through `outer`, the ones outside it. */
class Scope implements Frame {
  readonly handlers: Handlers;
  readonly inherited: boolean;
  readonly index: number;
  readonly outer: Scope | undefined;

  constructor(handlers: Handlers, inherited: boolean, m: Machine) {
    this.handlers = handlers;
    this.inherited = inherited;
    this.index = m.stack.length;
    this.outer = m.scope;
  }

  leave(m: Machine): void {
    m.scope = this.outer;
  }
}

/** A program waiting for the answer to an op. The handler working on that runs above this. */
export class Waiting implements Frame {
  readonly key: string;
  readonly answers: Scope;
  readonly index: number;
  readonly scope: Scope | undefined;

  constructor(key: string, answers: Scope, m: Machine) {
    this.key = key;
    this.answers = answers;
    this.index = m.stack.length;
    this.scope = m.scope;
  }

  leave(m: Machine): void {
    m.scope = this.scope;
  }

  // The handler ended without resuming, so its result replaces the program it handles.
  value(value: unknown, m: Machine): unknown {
    if (this.answers.inherited) {
      throw new Error(`'${this.key}' is handled outside this fiber, so that can't end it`);
    }
    return m.unwind(this.answers.index, succeed(value));
  }

  error(error: unknown, m: Machine): unknown {
    return m.unwind(this.answers.index, raise(error));
  }
}

/** Cleanup is running above this. See `Machine.cleanUp`. */
class CleaningUp implements Frame {
  readonly index: number;
  readonly then: unknown;

  constructor(index: number, then: unknown) {
    this.index = index;
    this.then = then;
  }

  value(_: unknown, m: Machine): unknown {
    return m.unwind(this.index, this.then);
  }

  error(error: unknown, m: Machine): unknown {
    return m.unwind(this.index, raise(error));
  }
}

/** Runs one program, up to the next point where a driver has a say. */
export class Machine<A = unknown> implements Disposable {
  readonly stack: Frame[] = [];
  scope: Scope | undefined;
  private current: Program;
  private turn: Turn<A> | undefined;
  private readonly preempt: boolean;
  private pastOp = false;
  private cancelled = false;

  constructor(program: AnyKyoot, options: { readonly preempt?: boolean } = {}) {
    this.current = program as unknown as Program;
    this.preempt = options.preempt ?? false;
  }

  // For drivers.

  /** Starts the program, or lets it past the op it was preempted at. */
  go(): Turn<A> {
    this.pastOp = true;
    return this.run();
  }

  /** Puts `program` in the place of the op the machine is suspended at. */
  resume(program: unknown): Turn<A> {
    this.current = program as Program;
    return this.run();
  }

  /** Abandons the program and runs its cleanup. Cleanup that was already running is cut short. */
  cancel(): Turn<A> {
    this.cancelled = true;
    return this.resume(new Program((m) => m.unwind(0, succeed(undefined))));
  }

  /** Has the machine cancel itself once the cleanup it is in is done. False if it isn't in any. */
  cancelAfterCleanup(): boolean {
    this.cancelled = this.isCleaningUp();
    return this.cancelled;
  }

  /** Cancels, and doesn't answer what the cleanup asks for. */
  [Symbol.dispose](): void {
    let turn = this.cancel();
    while (turn.outcome !== "done" && turn.outcome !== "threw") turn = this.cancel();
    if (turn.outcome === "threw") throw turn.error;
  }

  /** The handlers a fiber forked here inherits, innermost first. Failures stay with their own fiber. */
  inherited(): ReadonlyArray<Handlers> {
    const handlers: Handlers[] = [];
    for (let scope = this.scope; scope !== undefined; scope = scope.outer) {
      if (!(FAIL in scope.handlers)) handlers.push(scope.handlers);
    }
    return handlers;
  }

  // For programs. Each returns the program to go on with.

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

  enter(handlers: Handlers, inherited: boolean): void {
    this.scope = new Scope(handlers, inherited, this);
    this.stack.push(this.scope);
  }

  perform(key: string, payload: unknown): unknown {
    let scope = this.scope;
    while (scope !== undefined && scope.handlers[key] === undefined) scope = scope.outer;
    if (scope === undefined) return this.stop({ outcome: "suspended", key, payload });
    if (this.preempt && !this.pastOp && key !== FAIL) {
      return this.stop({ outcome: "preempted", key, payload });
    }
    const op = new Waiting(key, scope, this);
    this.stack.push(op);
    this.scope = scope.outer;
    return scope.handlers[key]!(payload, op);
  }

  answer(op: Waiting, program: unknown): unknown {
    if (this.stack[op.index] !== op) {
      throw new Error("resume used outside the operation it answers");
    }
    // What the handler itself still had to do is abandoned first, and then this comes round again.
    if (this.stack.length > op.index + 1) return this.unwind(op.index + 1, this.current);
    this.pop();
    return program;
  }

  /** Runs `cleanup`. After that, unwinding goes on down to `index`, and then comes `then`. */
  cleanUp(
    cleanup: (m: Machine) => unknown,
    then: unknown,
    index: number = this.stack.length,
  ): unknown {
    this.stack.push(new CleaningUp(index, then));
    return cleanup(this);
  }

  /** Abandons everything above `index`, running the cleanup that takes, then goes on with `then`. */
  unwind(index: number, then: unknown): unknown {
    while (this.stack.length > index) {
      const { cancel } = this.pop()!;
      if (cancel !== undefined) return this.cleanUp(cancel, then, index);
    }
    if (!this.cancelled || this.isCleaningUp()) return then;
    // Wherever this was heading, a cancelled program doesn't go on from there.
    const end = then instanceof Raise ? then : succeed(undefined);
    return index === 0 ? end : this.unwind(0, end);
  }

  private isCleaningUp(): boolean {
    return this.stack.some((frame) => frame instanceof CleaningUp);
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
        // The types promise a program from every callback, but `any` gets through.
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
