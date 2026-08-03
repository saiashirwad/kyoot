import { Machine, type Outcome } from "./machine.ts";
import { FAIL_KEY, type AnyKyoot, type OnOp } from "./model.ts";
import { Result } from "./result.ts";

export type Answer =
  | { readonly kind: "resume"; readonly value: unknown }
  | { readonly kind: "resumeWith"; readonly program: AnyKyoot }
  | { readonly kind: "raise"; readonly error: unknown }
  | { readonly kind: "cancel" }
  | { readonly kind: "continue" };

export type Turn<A> =
  | { readonly outcome: "done"; readonly value: A }
  | { readonly outcome: "suspended"; readonly key: PropertyKey; readonly payload: unknown }
  | { readonly outcome: "preempted"; readonly key: PropertyKey; readonly payload: unknown }
  | { readonly outcome: "yielded" };

export interface SessionOptions {
  readonly budget?: number;
  readonly preempt?: boolean;
  readonly collectExit?: boolean;
}

export interface Session<A = unknown> extends Disposable {
  start(): Turn<A>;
  turn(answer: Answer): Turn<A>;
  handlers(): ReadonlyArray<readonly [PropertyKey, OnOp]>;
  readonly started: boolean;
  readonly finished: boolean;
}

export function openSession<A>(
  program: AnyKyoot,
  options?: SessionOptions & { readonly collectExit?: false },
): Session<A>;
export function openSession<A>(
  program: AnyKyoot,
  options: SessionOptions & { readonly collectExit: true },
): Session<Result<unknown, A>>;
export function openSession<A>(program: AnyKyoot, options: SessionOptions = {}): Session<any> {
  return new MachineSession<A>(program, options);
}

type State = "new" | "suspended" | "preempted" | "yielded" | "done";

class MachineSession<A> implements Session<A> {
  private readonly machine = new Machine();
  private readonly program: AnyKyoot;
  private readonly budget: number;
  private readonly collectExit: boolean;
  private state: State = "new";
  private pendingFail: unknown = undefined;
  private hasPendingFail = false;

  constructor(program: AnyKyoot, options: SessionOptions) {
    this.program = program;
    this.budget = options.budget ?? Infinity;
    this.collectExit = options.collectExit ?? false;
    this.machine.preempt = options.preempt ?? false;
  }

  get started(): boolean {
    return this.state !== "new";
  }

  get finished(): boolean {
    return this.state === "done";
  }

  start(): Turn<A> {
    if (this.state !== "new") throw new Error("session already started");
    return this.drive(() => this.machine.start(this.program, this.budget));
  }

  turn(answer: Answer): Turn<A> {
    if (this.state === "new") throw new Error("session not started");
    if (this.state === "done") throw new Error("session already finished");
    switch (answer.kind) {
      case "resume":
        this.requireSuspended(answer.kind);
        return this.drive(() => this.machine.resume(answer.value, this.budget));
      case "resumeWith":
        this.requireSuspended(answer.kind);
        return this.drive(() => this.machine.resumeWith(answer.program, this.budget));
      case "raise":
        this.requireSuspended(answer.kind);
        return this.drive(() => this.machine.raise(answer.error, this.budget));
      case "cancel":
        return this.drive(() => this.machine.cancel(this.budget));
      case "continue":
        if (this.state !== "preempted" && this.state !== "yielded") {
          throw new Error(`cannot continue while ${this.state}`);
        }
        return this.drive(() => this.machine.continue(this.budget));
    }
  }

  handlers(): ReadonlyArray<readonly [PropertyKey, OnOp]> {
    return this.machine.snapshotHandlers();
  }

  [Symbol.dispose](): void {
    if (this.state === "new" || this.state === "done") return;
    while (this.turn({ kind: "cancel" }).outcome !== "done") {
      // keep cancelling until the program finishes
    }
  }

  private requireSuspended(kind: Answer["kind"]): void {
    if (this.state !== "suspended") throw new Error(`cannot ${kind} while ${this.state}`);
  }

  private drive(run: () => Outcome): Turn<A> {
    let outcome: Outcome;
    try {
      outcome = run();
    } catch (error) {
      this.state = "done";
      throw error;
    }
    return this.settle(outcome);
  }

  private settle(outcome: Outcome): Turn<A> {
    let o = outcome;
    while (true) {
      if (o === "done") {
        this.state = "done";
        const value = this.collectExit
          ? this.hasPendingFail
            ? Result.fail(this.pendingFail)
            : Result.ok(this.machine.value)
          : this.machine.value;
        return { outcome: "done", value: value as A };
      }
      if (o === "yielded") {
        this.state = "yielded";
        return { outcome: "yielded" };
      }
      const key = this.machine.key;
      const payload = this.machine.payload;
      if (o === "preempt") {
        this.state = "preempted";
        return { outcome: "preempted", key, payload };
      }
      if (this.collectExit && !this.hasPendingFail && key === FAIL_KEY) {
        this.pendingFail = payload;
        this.hasPendingFail = true;
        try {
          o = this.machine.cancel(this.budget);
        } catch (error) {
          this.state = "done";
          throw error;
        }
        continue;
      }
      this.state = "suspended";
      return { outcome: "suspended", key, payload };
    }
  }
}
