import { FAIL, node, raise, succeed, unit, type AnyKyoot, type Handlers } from "./core.ts";

/** Where a machine stopped. */
export type Turn<A = unknown> =
  | { readonly outcome: "done"; readonly value: A }
  /** At an op that no handler answers, so the driver has to. */
  | { readonly outcome: "suspended"; readonly key: string; readonly payload: unknown }
  /** In front of an op that a handler is about to answer. Only with `preempt`. */
  | { readonly outcome: "preempted"; readonly key: string; readonly payload: unknown };

const notAProgram = (value: unknown) =>
  new TypeError(`expected a Kyoot program, got ${String(value)}`);

/** The types promise a program from every callback, but `any` gets through. */
const given = (value: AnyKyoot): AnyKyoot => value ?? raise(notAProgram(value));

/** What to do when the program running above this on the stack is over. */
interface Frame {
  /** It ended with a value. Without this, the value passes through. */
  value?(value: unknown, m: Machine): AnyKyoot;
  /** It threw. Without this, so does the program below. */
  error?(error: unknown, m: Machine): AnyKyoot;
  /** It was abandoned. Returns the cleanup that takes, if any. */
  cancel?(m: Machine): AnyKyoot | undefined;
  /** Called first in every case, to restore the handlers in reach below. */
  leave?(m: Machine): void;
}

class ThenFrame implements Frame {
  readonly f: (value: unknown) => AnyKyoot;

  constructor(f: (value: unknown) => AnyKyoot) {
    this.f = f;
  }

  value(value: unknown): AnyKyoot {
    return given(this.f(value));
  }
}

class GenFrame implements Frame {
  readonly generator: Generator<AnyKyoot, unknown, unknown>;

  constructor(generator: Generator<AnyKyoot, unknown, unknown>) {
    this.generator = generator;
  }

  value(value: unknown, m: Machine): AnyKyoot {
    return this.after(this.generator.next(value), m);
  }

  error(error: unknown, m: Machine): AnyKyoot {
    return this.after(this.generator.throw(error), m);
  }

  cancel(m: Machine): AnyKyoot | undefined {
    const step = this.generator.return(undefined);
    return step.done ? undefined : this.after(step, m);
  }

  private after(step: IteratorResult<AnyKyoot, unknown>, m: Machine): AnyKyoot {
    if (step.done) return succeed(step.value);
    m.stack.push(this);
    return given(step.value);
  }
}

class HandlerFrame implements Frame {
  readonly handlers: Handlers;
  readonly index: number;
  readonly outer: HandlerFrame | undefined;

  constructor(handlers: Handlers, index: number, outer: HandlerFrame | undefined) {
    this.handlers = handlers;
    this.index = index;
    this.outer = outer;
  }

  leave(m: Machine): void {
    m.scope = this.outer;
  }
}

/** A program waiting for the answer to an op. Above it runs the handler that is working on one. */
class OpFrame implements Frame {
  readonly handler: HandlerFrame;
  readonly index: number;
  readonly scope: HandlerFrame | undefined;

  constructor(handler: HandlerFrame, index: number, scope: HandlerFrame | undefined) {
    this.handler = handler;
    this.index = index;
    this.scope = scope;
  }

  leave(m: Machine): void {
    m.scope = this.scope;
  }

  // The handler ended without resuming, so its result replaces the program it handles.
  value(value: unknown, m: Machine): AnyKyoot {
    return m.unwind(this.handler.index, succeed(value));
  }

  error(error: unknown, m: Machine): AnyKyoot {
    return m.unwind(this.handler.index, raise(error));
  }
}

class CatchFrame implements Frame {
  readonly f: (defect: unknown) => AnyKyoot;

  constructor(f: (defect: unknown) => AnyKyoot) {
    this.f = f;
  }

  error(error: unknown): AnyKyoot {
    return this.f(error);
  }
}

class EnsureFrame implements Frame {
  readonly cleanup: AnyKyoot;

  constructor(cleanup: AnyKyoot) {
    this.cleanup = cleanup;
  }

  value(value: unknown, m: Machine): AnyKyoot {
    m.stack.push(new UnwindFrame(m.stack.length, succeed(value)));
    return this.cleanup;
  }

  error(error: unknown, m: Machine): AnyKyoot {
    m.stack.push(new UnwindFrame(m.stack.length, raise(error)));
    return this.cleanup;
  }

  cancel(): AnyKyoot {
    return this.cleanup;
  }
}

/** Cleanup is running above this. After it, unwinding goes on down to `index`, and then `then` runs. */
class UnwindFrame implements Frame {
  readonly index: number;
  readonly then: AnyKyoot;

  constructor(index: number, then: AnyKyoot) {
    this.index = index;
    this.then = then;
  }

  value(_: unknown, m: Machine): AnyKyoot {
    return m.unwind(this.index, this.then);
  }

  error(error: unknown, m: Machine): AnyKyoot {
    return m.unwind(this.index, raise(error));
  }
}

/** Runs one program, up to the next point where a driver has a say. */
export class Machine<A = unknown> implements Disposable {
  readonly stack: Frame[] = [];
  /** The innermost handler in reach of the code that is running. */
  scope: HandlerFrame | undefined;
  private current: AnyKyoot;
  private cancelled = false;
  private readonly preempt: boolean;

  constructor(program: AnyKyoot, options: { readonly preempt?: boolean } = {}) {
    this.current = program;
    this.preempt = options.preempt ?? false;
  }

  /** Starts the program, or lets it past the op it was preempted at. */
  go(): Turn<A> {
    return this.run(true);
  }

  /** Puts `program` in the place of the op the machine is suspended at. */
  resume(program: AnyKyoot): Turn<A> {
    this.current = program;
    return this.run();
  }

  /** Abandons the program and runs its cleanup. Cleanup that was already running is cut short. */
  cancel(): Turn<A> {
    this.cancelled = true;
    this.current = this.unwind(0, unit);
    return this.run();
  }

  /** Has the machine cancel itself once the cleanup it is in is done. False if it isn't in any. */
  cancelAfterCleanup(): boolean {
    this.cancelled = this.isCleaningUp();
    return this.cancelled;
  }

  [Symbol.dispose](): void {
    while (this.cancel().outcome !== "done");
  }

  /** The handlers a fiber forked here inherits, innermost first. Failures stay with their own fiber. */
  inherited(): ReadonlyArray<Handlers> {
    const handlers: Handlers[] = [];
    for (let h = this.scope; h !== undefined; h = h.outer) {
      if (!(FAIL in h.handlers)) handlers.push(h.handlers);
    }
    return handlers;
  }

  /** Abandons everything above `index`, running the cleanup that takes, then goes on with `then`. */
  unwind(index: number, then: AnyKyoot): AnyKyoot {
    while (true) {
      while (this.stack.length > index) {
        const frame = this.pop()!;
        if (frame.cancel === undefined) continue;
        this.stack.push(new UnwindFrame(index, then));
        try {
          const cleanup = frame.cancel(this);
          if (cleanup !== undefined) return cleanup;
        } catch (error) {
          then = raise(error);
        }
        this.stack.pop();
      }
      if (!this.cancelled || this.isCleaningUp()) return then;
      // Wherever this was heading, a cancelled program doesn't go on from there.
      if (node(then).tag !== "raise") then = unit;
      if (index === 0) return then;
      index = 0;
    }
  }

  private isCleaningUp(): boolean {
    return this.stack.some((frame) => frame instanceof UnwindFrame);
  }

  private pop(): Frame | undefined {
    const frame = this.stack.pop();
    frame?.leave?.(this);
    return frame;
  }

  private run(pastOp = false): Turn<A> {
    while (true) {
      try {
        const n = node(this.current);
        switch (n.tag) {
          case "pure": {
            let frame = this.pop();
            while (frame !== undefined && frame.value === undefined) frame = this.pop();
            if (frame === undefined) return { outcome: "done", value: n.a as A };
            this.current = frame.value!(n.a, this);
            break;
          }
          case "raise":
            throw n.a;
          case "op": {
            let h = this.scope;
            while (h !== undefined && h.handlers[n.a] === undefined) h = h.outer;
            if (h === undefined) return { outcome: "suspended", key: n.a, payload: n.b };
            if (this.preempt && !pastOp && n.a !== FAIL) {
              return { outcome: "preempted", key: n.a, payload: n.b };
            }
            const op = new OpFrame(h, this.stack.length, this.scope);
            this.stack.push(op);
            this.scope = h.outer;
            this.current = given(h.handlers[n.a]!(n.b, op));
            break;
          }
          case "gen":
            this.stack.push(new GenFrame(n.a));
            this.current = unit;
            break;
          case "flatMap":
            this.stack.push(new ThenFrame(n.b));
            this.current = n.a;
            break;
          case "handler":
            this.scope = new HandlerFrame(n.b, this.stack.length, this.scope);
            this.stack.push(this.scope);
            this.current = n.a;
            break;
          case "catch":
            this.stack.push(new CatchFrame(n.b));
            this.current = n.a;
            break;
          case "ensure":
            this.stack.push(new EnsureFrame(n.b));
            this.current = n.a;
            break;
          case "resume": {
            const op = n.a as OpFrame;
            if (this.stack[op.index] !== op) {
              throw new Error("resume used outside the operation it answers");
            }
            if (this.stack.length > op.index + 1) {
              // The handler's own frames go first, and then this comes round again.
              this.current = this.unwind(op.index + 1, this.current);
            } else {
              this.pop();
              this.current = given(n.b);
            }
            break;
          }
          default:
            throw notAProgram(n);
        }
      } catch (error) {
        this.current = this.fail(error);
      }
      pastOp = false;
    }
  }

  private fail(error: unknown): AnyKyoot {
    while (true) {
      const frame = this.pop();
      if (frame === undefined) throw error;
      if (frame.error === undefined) continue;
      try {
        return frame.error(error, this);
      } catch (next) {
        error = next;
      }
    }
  }
}
