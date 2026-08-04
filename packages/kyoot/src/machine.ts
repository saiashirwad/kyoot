import { KyootImpl, makeHandler, node, raise, succeed, unit } from "./core.ts";
import type { AnyKyoot, OnOp, RuntimeResume } from "./core.ts";

export type Outcome = "done" | "suspended" | "yielded" | "preempt";

const STALE = "resume used outside the operation it answers";

const notAProgram = (value: unknown) =>
  new TypeError(`expected a Kyoot program, got ${String(value)}`);

/**
 * The types promise a program from every callback, but `any` gets through, and the loop would read
 * a missing one as the end of the run and skip the cleanup.
 */
const given = (value: AnyKyoot): AnyKyoot => value ?? raise(notAProgram(value));

interface Frame {
  value?(v: unknown, m: Machine): AnyKyoot | undefined;
  error?(e: unknown, m: Machine): AnyKyoot | undefined;
  cancel?(m: Machine): AnyKyoot | undefined;
}

type Entry = Frame | KyootImpl<unknown> | ((a: unknown) => unknown);

class GenFrame implements Frame {
  readonly generator: Generator<AnyKyoot, unknown, unknown>;

  constructor(generator: Generator<AnyKyoot, unknown, unknown>) {
    this.generator = generator;
  }

  value(v: unknown, m: Machine): AnyKyoot {
    return this.step(this.generator.next(v), m);
  }

  error(e: unknown, m: Machine): AnyKyoot {
    return this.step(this.generator.throw(e), m);
  }

  cancel(m: Machine): AnyKyoot | undefined {
    const step = this.generator.return(undefined);
    return step.done ? undefined : this.step(step, m);
  }

  private step(step: IteratorResult<AnyKyoot, unknown>, m: Machine): AnyKyoot {
    while (!step.done) {
      const yielded = node(step.value);
      if (yielded?._tag !== "pure" || !m.spend()) {
        m.push(this);
        return given(step.value);
      }
      step = this.generator.next(yielded.a);
    }
    return succeed(step.value);
  }
}

class HandlerFrame implements Frame {
  readonly value?: undefined;
  readonly key: PropertyKey;
  readonly onOp: OnOp;
  readonly index: number;
  readonly prev: HandlerFrame | undefined;

  constructor(key: PropertyKey, onOp: OnOp, index: number, prev: HandlerFrame | undefined) {
    this.key = key;
    this.onOp = onOp;
    this.index = index;
    this.prev = prev;
  }
}

class Mask implements Frame {
  readonly handler: HandlerFrame;
  readonly index: number;
  readonly prev: Mask | undefined;

  constructor(handler: HandlerFrame, index: number, prev: Mask | undefined) {
    this.handler = handler;
    this.index = index;
    this.prev = prev;
  }

  value(answer: unknown, m: Machine): AnyKyoot {
    return m.cancelTo(this.handler.index, succeed(answer));
  }

  error(e: unknown, m: Machine): AnyKyoot {
    return m.cancelTo(this.handler.index, raise(e));
  }
}

class CatchFrame implements Frame {
  readonly f: (d: unknown) => AnyKyoot;

  constructor(f: (d: unknown) => AnyKyoot) {
    this.f = f;
  }

  error(e: unknown): AnyKyoot {
    return this.f(e);
  }
}

class EnsureFrame implements Frame {
  readonly cleanup: AnyKyoot;

  constructor(cleanup: AnyKyoot) {
    this.cleanup = cleanup;
  }

  value(v: unknown): AnyKyoot {
    return this.cleanup.flatMap(() => succeed(v));
  }

  error(e: unknown): AnyKyoot {
    return this.cleanup.flatMap(() => raise(e));
  }

  cancel(): AnyKyoot {
    return this.cleanup;
  }
}

class Unwind implements Frame {
  readonly cancel?: undefined;
  readonly index: number;
  readonly then: AnyKyoot;
  /** The whole program was cancelled, so nothing its cleanup does may bring it back. */
  readonly final: boolean;

  constructor(index: number, then: AnyKyoot, final: boolean) {
    this.index = index;
    this.then = then;
    this.final = final;
  }

  value(_: unknown, m: Machine): AnyKyoot {
    return m.cancelTo(this.index, this.then, this.final);
  }

  error(e: unknown, m: Machine): AnyKyoot {
    return m.cancelTo(this.index, raise(e), this.final);
  }
}

const resumer = (mask: Mask): RuntimeResume => {
  const resume = (value: unknown): AnyKyoot => new KyootImpl("resume", mask, value);
  resume.with = (program: AnyKyoot): AnyKyoot => new KyootImpl("resumeWith", mask, program);
  return resume;
};

export class Machine {
  private readonly stack: Entry[] = [];
  private handlers: Map<PropertyKey, HandlerFrame> | undefined;
  private mask: Mask | undefined;
  private current!: AnyKyoot;
  private remaining = Infinity;
  preempt = false;
  private allowNextOp = false;

  value: unknown;
  key: PropertyKey = "";
  payload: unknown;

  start(program: AnyKyoot, budget = Infinity): Outcome {
    this.current = program;
    return this.run(budget);
  }

  continue(budget = Infinity): Outcome {
    return this.run(budget);
  }

  resume(value: unknown, budget = Infinity): Outcome {
    this.current = succeed(value);
    return this.run(budget);
  }

  resumeWith(program: AnyKyoot, budget = Infinity): Outcome {
    this.current = program;
    return this.run(budget);
  }

  raise(error: unknown, budget = Infinity): Outcome {
    this.current = raise(error);
    return this.run(budget);
  }

  cancel(budget = Infinity): Outcome {
    // The op a preempted machine was let past is never performed; the cleanup's first op is not it.
    this.allowNextOp = false;
    this.current = this.cancelTo(0, unit, true);
    return this.run(budget);
  }

  snapshotHandlers(): ReadonlyArray<readonly [PropertyKey, OnOp]> {
    return this.visibleHandlers().map((h) => [h.key, h.onOp] as const);
  }

  /**
   * Handler frames visible at the current point. With a key: that key's
   * chain, innermost first, skipping frames an active mask hides. Without:
   * every visible frame in stack order, excluding local handlers.
   */
  private visibleHandlers(key?: PropertyKey): HandlerFrame[] {
    const stack = this.stack;
    if (key !== undefined) {
      let m = this.mask;
      while (m !== undefined && stack[m.index] !== m) m = m.prev;
      this.mask = m;
      const frames: HandlerFrame[] = [];
      for (let h = this.top(key); h !== undefined; h = h.prev) {
        while (m !== undefined && m.handler.index > h.index) m = m.prev;
        if (m !== undefined && h.index < m.index) continue;
        frames.push(h);
      }
      return frames;
    }
    const masks: Mask[] = [];
    for (let m = this.mask; m !== undefined; m = m.prev) {
      if (stack[m.index] === m) masks.push(m);
    }
    const frames: HandlerFrame[] = [];
    for (let i = 0; i < stack.length; i++) {
      const entry = stack[i];
      if (!(entry instanceof HandlerFrame) || entry.onOp.local) continue;
      let hidden = false;
      for (let j = 0; j < masks.length; j++) {
        const m = masks[j]!;
        if (i >= m.handler.index && i < m.index) {
          hidden = true;
          break;
        }
      }
      if (!hidden) frames.push(entry);
    }
    return frames;
  }

  push(entry: Entry): void {
    this.stack.push(entry);
  }

  spend(): boolean {
    if (this.remaining <= 0) return false;
    this.remaining--;
    return true;
  }

  cancelTo(index: number, then: AnyKyoot, final = false): AnyKyoot {
    const stack = this.stack;
    while (stack.length > index) {
      const entry = stack.pop()!;
      if (typeof entry === "function" || entry instanceof KyootImpl) continue;
      if (entry instanceof Unwind && entry.final && !final) {
        // Cleanup failed or aborted into a handler outside it: finish the cancel instead.
        final = true;
        index = entry.index;
        if (node(then)._tag !== "raise") then = entry.then;
        continue;
      }
      if (entry.cancel === undefined) continue;
      stack.push(new Unwind(index, then, final));
      try {
        const cleanup = entry.cancel(this);
        if (cleanup !== undefined) return cleanup;
      } catch (error) {
        then = raise(error);
      }
      stack.pop();
    }
    return then;
  }

  private run(budget: number): Outcome {
    this.remaining = budget;
    while (true) {
      if (!this.spend()) return "yielded";
      try {
        const n = node(this.current);
        switch (n._tag) {
          case "pure": {
            const next = this.deliver(n.a);
            if (next === undefined) return "done";
            this.current = next;
            break;
          }
          case "map":
            this.stack.push(n.b);
            this.current = n.a;
            break;
          case "flatMap":
            this.stack.push(this.current as KyootImpl<unknown>);
            this.current = n.a;
            break;
          case "gen":
            this.current = new GenFrame(n.a()).value(undefined, this);
            break;
          case "op": {
            if (this.preempt && !this.allowNextOp && n.c === 0) {
              const seen = this.visibleHandlers(n.a)[0];
              if (seen !== undefined && !seen.onOp.atomic) {
                this.key = n.a;
                this.payload = n.b;
                this.allowNextOp = true;
                return "preempt";
              }
            }
            this.allowNextOp = false;
            const next = this.perform(n.a, n.b, n.c);
            if (next === undefined) {
              this.key = n.a;
              this.payload = n.b;
              return "suspended";
            }
            this.current = next;
            break;
          }
          case "handler": {
            const frame = new HandlerFrame(n.b, n.c, this.stack.length, this.top(n.b));
            (this.handlers ??= new Map()).set(n.b, frame);
            this.stack.push(frame);
            this.current = n.a;
            break;
          }
          case "catch":
            this.stack.push(new CatchFrame(n.b));
            this.current = n.a;
            break;
          case "ensure":
            this.stack.push(new EnsureFrame(n.b));
            this.current = n.a;
            break;
          case "resume":
          case "resumeWith": {
            const next = this.resumeAt(this.current);
            if (next === undefined) return "done";
            this.current = next;
            break;
          }
          case "raise":
            throw n.a;
          default:
            throw notAProgram(n);
        }
      } catch (error) {
        this.current = this.fail(error);
      }
    }
  }

  private deliver(v: unknown): AnyKyoot | undefined {
    const stack = this.stack;
    while (true) {
      const entry = stack.pop();
      if (entry === undefined) {
        this.value = v;

        stack.length = 0;
        this.handlers = undefined;
        this.mask = undefined;
        return undefined;
      }
      if (typeof entry === "function") {
        v = entry(v);
        continue;
      }
      if (entry instanceof KyootImpl) return given((entry.b as (a: unknown) => AnyKyoot)(v));
      if (entry.value === undefined) continue;
      const next = entry.value(v, this);
      if (next !== undefined) return next;
    }
  }

  private fail(error: unknown): AnyKyoot {
    const stack = this.stack;
    while (stack.length > 0) {
      const entry = stack.pop()!;
      if (typeof entry === "function" || entry instanceof KyootImpl) continue;
      if (entry.error === undefined) continue;
      try {
        const next = entry.error(error, this);
        if (next !== undefined) return next;
      } catch (next) {
        error = next;
      }
    }
    throw error;
  }

  private top(key: PropertyKey): HandlerFrame | undefined {
    const handlers = this.handlers;
    if (handlers === undefined) return undefined;
    const stack = this.stack;
    const first = handlers.get(key);
    let h = first;
    while (h !== undefined && stack[h.index] !== h) h = h.prev;
    if (h !== first) {
      if (h === undefined) handlers.delete(key);
      else handlers.set(key, h);
    }
    return h;
  }

  private perform(key: PropertyKey, payload: unknown, skip: number): AnyKyoot | undefined {
    const h = this.visibleHandlers(key)[skip];
    if (h === undefined) return undefined;
    const stack = this.stack;
    const mask = new Mask(h, stack.length, this.mask);
    this.mask = mask;
    stack.push(mask);
    return given(h.onOp(payload, resumer(mask), skip + 1));
  }

  private resumeAt(k: AnyKyoot): AnyKyoot | undefined {
    const n = node(k) as { _tag: "resume" | "resumeWith"; a: Mask; b: unknown };
    const mask = n.a;
    const stack = this.stack;
    if (stack[mask.index] !== mask) throw new Error(STALE);
    if (stack.length > mask.index + 1) return this.cancelTo(mask.index + 1, k);
    stack.pop();
    return n._tag === "resumeWith" ? given(n.b as AnyKyoot) : this.deliver(n.b);
  }
}

export const wrapHandlers = (
  program: AnyKyoot,
  inherited: ReadonlyArray<readonly [PropertyKey, OnOp]>,
): AnyKyoot => {
  let k = program;
  for (let i = inherited.length - 1; i >= 0; i--) {
    const [key, onOp] = inherited[i]!;
    k = makeHandler(key, k, onOp);
  }
  return k;
};
