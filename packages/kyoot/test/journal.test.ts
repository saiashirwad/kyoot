import assert from "node:assert/strict";
import { test } from "node:test";
import * as Example from "../examples/journal.ts";
import { effect, Kyoot, op } from "../src/index.ts";
import * as Journal from "../src/journal.ts";
import { pending } from "./support.ts";

const Ui = effect("ui", { ask: op<string, string>(), confirm: op<string, boolean>() });
const Report = effect("report", { send: op<unknown>() });
const Host = effect("host", { ask: op<void, any>() });

const order = Kyoot.gen(function* () {
  const items: string[] = [];
  while (true) {
    const item = yield* Ui.ask("item?");
    if (item === "done") break;
    items.push(item);
  }
  const ok = yield* Ui.confirm(`buy ${items.join(", ")}?`);
  return ok ? `bought ${items.join(", ")}` : "cancelled";
});

/** What is left of a journal after a restart. */
const restart = (journal: Journal.Entry[]): Journal.Entry[] => JSON.parse(JSON.stringify(journal));

test("a program picks up where it was, and then goes on", () => {
  let journal: Journal.Entry[] = [];
  for (const item of ["apple", "pear", "done"]) {
    const step = pending(Journal.step(order, journal));
    assert.ok(step.key === "ui/ask");
    step.resume(item);
    journal = restart(journal);
  }
  const step = pending(Journal.step(order, journal));
  assert.ok(step.key === "ui/confirm");
  assert.equal(step.payload, "buy apple, pear?");
  const bought = { done: true, value: "bought apple, pear" };
  assert.deepEqual(step.resume(true), bought);
  assert.deepEqual(Journal.step(order, restart(journal)), bought);
  assert.deepEqual(journal[0], { key: "ui/ask", payload: "item?", kind: "resume", value: "apple" });
});

test("a cancel is recorded too, and then the cleanup is where it picks up", () => {
  const program = Ui.ask("n").pipe(Kyoot.ensuring(() => Report.send("closing")));
  const journal: Journal.Entry[] = [];
  pending(Journal.step(program, journal)).cancel();
  const step = pending(Journal.step(program, restart(journal)));
  assert.deepEqual([step.key, step.payload], ["report/send", "closing"]);
  assert.ok(step.key === "report/send");
  assert.deepEqual(step.resume(), { done: true, value: undefined });
});

test("dispose closes the program, and leaves the journal alone", () => {
  let closed = 0;
  const journal: Journal.Entry[] = [];
  const program = Ui.ask("n").pipe(Kyoot.ensuring(() => closed++));
  pending(Journal.step(program, journal))[Symbol.dispose]();
  assert.deepEqual([closed, journal], [1, []]);
});

// What a journal remembers.

test("an Error survives a restart, but for its class", () => {
  class Declined extends Error {
    override readonly name = "Declined";
    readonly code = 402;
  }
  class HttpError extends Error {
    readonly code = 402;
    readonly request = "left out";
    toJSON() {
      return { message: this.message, code: this.code };
    }
  }
  const program = Kyoot.gen(function* () {
    try {
      return yield* Ui.ask("pay");
    } catch (error) {
      const { name, message, code, cause } = error as Declined;
      // Reporting the error itself checks that a replayed one still counts as the same.
      yield* Report.send(error);
      return [error instanceof Error, name, message, code, (cause as Error).message];
    }
  });
  const options = { cause: new Error("bank said no") };
  for (const error of [new Declined("no funds", options), new HttpError("no funds", options)]) {
    const journal: Journal.Entry[] = [];
    const report = pending(pending(Journal.step(program, journal)).raise(error));
    assert.ok(report.key === "report/send");
    const live = report.resume();
    assert.deepEqual(live, {
      done: true,
      value: [true, error.name, "no funds", 402, "bank said no"],
    });
    assert.deepEqual(Journal.step(program, restart(journal)), live);
  }
});

test("a field of an Error that JSON can't hold is left out, and doesn't spoil the journal", () => {
  const socket: { self?: unknown } = {};
  socket.self = socket;
  const reset = Object.assign(new Error("reset"), { code: "ECONNRESET", socket, bytes: 5n });
  reset.cause = reset;
  const program = Ui.ask("read").pipe(
    Kyoot.catchDefect((error) => `${(error as Error).message} ${(error as { code: string }).code}`),
  );
  const journal: Journal.Entry[] = [];
  const live = pending(Journal.step(program, journal)).raise(reset);
  assert.deepEqual(live, { done: true, value: "reset ECONNRESET" });
  assert.deepEqual(Journal.step(program, restart(journal)), live);
});

test("changing a payload or an answer later doesn't change what was recorded", () => {
  const Chat = effect("chat", {
    send: op<{ readonly history: string[] }, { text: string; reads: number }>(),
  });
  const program = Kyoot.gen(function* () {
    const history: string[] = [];
    while (history.length < 3) {
      const reply = yield* Chat.send({ history });
      reply.reads++;
      history.push(`${reply.text}${reply.reads}`);
    }
    return history;
  });
  let journal: Journal.Entry[] = [];
  let step = Journal.step(program, journal);
  for (const text of ["a", "b", "c"]) {
    step = pending(step).resume({ text, reads: 0 });
    // Replayed twice: in memory, and after a restart.
    assert.equal(Journal.step(program, journal).done, step.done);
    journal = restart(journal);
    step = Journal.step(program, journal);
  }
  assert.deepEqual(step, { done: true, value: ["a1", "b1", "c1"] });
  assert.deepEqual(
    journal.map((entry) => [entry.payload, entry.kind === "resume" && entry.value]),
    [
      [{ history: [] }, { text: "a", reads: 0 }],
      [{ history: ["a1"] }, { text: "b", reads: 0 }],
      [{ history: ["a1", "b1"] }, { text: "c", reads: 0 }],
    ],
  );
});

test("an answer may contain the same thing twice, or itself", () => {
  const point = { x: 1 };
  const names: Record<string, string[]> = Object.assign(Object.create(null), { a: ["ada"] });
  const reset = new Error("reset");
  const answer: Record<string, unknown> = { a: point, b: point, names, errors: [reset, reset] };
  answer.self = answer;
  const journal: Journal.Entry[] = [];
  const program = Host.ask();
  pending(Journal.step(program, journal)).resume(answer);
  point.x = 2;
  names.a!.push("bob");

  const replayed = Journal.step(program, journal);
  assert.ok(replayed.done);
  const { a, b, names: kept, errors, self } = replayed.value;
  assert.deepEqual([a, b, { ...kept }], [{ x: 1 }, { x: 1 }, { a: ["ada"] }]);
  assert.ok(errors[0] instanceof Error && errors[0] === errors[1] && self === replayed.value);
});

test("the program, its host and the journal don't share anything that can change", () => {
  const program = Kyoot.gen(function* () {
    const sent = { n: 1 };
    const got = yield* Host.ask().flatMap((got) => Report.send(sent).map(() => got));
    yield* Report.send("end");
    return [sent.n, got.n];
  });
  const journal: Journal.Entry[] = [];
  const answer = { n: 1 };
  const report = pending(pending(Journal.step(program, journal)).resume(answer as never));
  answer.n = 9;
  (report.payload as { n: number }).n = 9;
  const live = pending(report.resume(undefined as never)).resume(undefined as never);
  assert.deepEqual(live, { done: true, value: [1, 1] });
  assert.deepEqual(Journal.step(program, restart(journal)), live);
});

test("an answer that looks like a stored Error is still what it was", () => {
  const inner = { "kyoot/error": null, fields: { n: 1 } };
  const error = Object.assign(new Error("odd"), { "kyoot/error": inner });
  for (const answer of [inner, { "kyoot/error": { name: "X" }, inner }, { inner }]) {
    const journal: Journal.Entry[] = [];
    pending(Journal.step(Host.ask(), journal)).resume(answer);
    assert.deepEqual(Journal.step(Host.ask(), restart(journal)), { done: true, value: answer });
  }
  const journal: Journal.Entry[] = [];
  pending(Journal.step(Host.ask(), journal)).resume(error);
  const replayed = Journal.step(Host.ask(), restart(journal));
  assert.ok(replayed.done && replayed.value instanceof Error);
  assert.deepEqual(replayed.value["kyoot/error" as never], inner);
});

test("a program is closed if a payload or an answer can't be recorded", () => {
  let closed = 0;
  const unreadable = {
    get n(): number {
      throw new Error("unreadable");
    },
  };
  const closing = Kyoot.ensuring(() => closed++);
  const step = pending(Journal.step(Host.ask().pipe(closing)));
  assert.throws(() => step.resume(unreadable), /unreadable/);
  assert.throws(() => Journal.step(Report.send(unreadable).pipe(closing)), /unreadable/);
  assert.equal(closed, 2);
});

// When the program has changed.

test("the order of the keys in a payload doesn't matter", () => {
  const journal: Journal.Entry[] = [];
  pending(Journal.step(Report.send({ a: 1, b: { c: 2, d: 3 } }), journal)).resume();
  const reordered = Journal.step(Report.send({ b: { d: 3, c: 2 }, a: 1 }), restart(journal));
  assert.equal(reordered.done, true);
});

const diverges = (program: Kyoot<unknown, any>, journal: Journal.Entry[], message: string) => {
  assert.throws(() => Journal.step(program, journal), { name: "Diverged", message });
};

test("a program that does something else than what was recorded has diverged", () => {
  const journal: Journal.Entry[] = [];
  const step = pending(Journal.step(order, journal));
  assert.ok(step.key === "ui/ask");
  step.resume("apple");
  const recorded = `journal entry 0 answers 'ui/ask' "item?", but the program`;
  diverges(Ui.ask("what?"), restart(journal), `${recorded} asked for 'ui/ask' "what?"`);
  diverges(Ui.confirm("item?"), restart(journal), `${recorded} asked for 'ui/confirm' "item?"`);
  diverges(Kyoot.succeed("that's enough"), restart(journal), `${recorded} ended`);

  const boom = new Error("boom");
  const throwing = Ui.ask("item?").map(() => {
    throw boom;
  });
  assert.throws(
    () => Journal.step(throwing, [...journal, ...journal]),
    (e) => e instanceof Journal.Diverged && e.index === 1 && e.cause === boom,
  );
});

test("payloads are compared by what is in them, even if JSON can't hold that", () => {
  type Node = { readonly cents: bigint; next?: Node };
  const pay = (cents: bigint) => {
    const loop: Node = { cents };
    loop.next = { cents, next: loop };
    return Report.send(loop).map(() => "paid");
  };
  const journal: Journal.Entry[] = [];
  pending(Journal.step(pay(5n), journal)).resume();
  assert.deepEqual(Journal.step(pay(5n), journal), { done: true, value: "paid" });
  const [five, six] = ["5n", "6n"].map(
    (n) => `'report/send' {"cents":"${n}","next":{"cents":"${n}","next":"[Circular]"}}`,
  );
  diverges(pay(6n), journal, `journal entry 0 answers ${five}, but the program asked for ${six}`);
  const same = () => true;
  assert.deepEqual(Journal.step(pay(6n), journal, { same }), { done: true, value: "paid" });

  const fan = { name: "ada" };
  const twice = Report.send({ from: fan, to: fan });
  const sent: Journal.Entry[] = [];
  pending(Journal.step(twice, sent)).resume();
  assert.equal(Journal.step(twice, restart(sent)).done, true, "the same thing twice is no loop");
});

test("a program that has diverged is closed", () => {
  let closed = 0;
  const broken = new Error("cleanup broke");
  const program = Ui.ask("pen").pipe(
    Kyoot.ensuring(() => {
      closed++;
      throw broken;
    }),
  );
  const journal: Journal.Entry[] = [
    { key: "ui/ask", payload: "book", kind: "resume", value: "12" },
  ];
  assert.throws(
    () => Journal.step(program, journal),
    (e) => e instanceof Journal.Diverged && e.cause === broken,
  );
  const same = () => {
    throw new Error("bad comparison");
  };
  assert.throws(() => Journal.step(program, journal, { same }), /bad comparison/);
  assert.equal(closed, 2);
});

test("the example: an order survives across requests, and is charged once", () => {
  const ask = (answer?: string | boolean) => Example.request("test-order", answer);
  assert.deepEqual(ask(), { question: "Add an item, or 'done'" });
  ask("book");
  assert.deepEqual(ask("done"), { question: "Pay $12 for book?" });
  const before = Example.charges.length;
  const paid = ask(true);
  assert.ok("result" in paid && paid.result.startsWith("paid, receipt"));
  assert.deepEqual(ask(), paid);
  assert.equal(Example.charges.length, before + 1);
});

test("the example: a declined payment is still declined after a restart", () => {
  const ask = (answer?: string | boolean) => Example.request("test-declined", answer);
  for (const item of ["desk", "lamp", "chair", "done"]) ask(item);
  const declined = { result: "declined: over the limit" };
  assert.deepEqual([ask(true), ask()], [declined, declined]);
});
