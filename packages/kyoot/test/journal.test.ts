import assert from "node:assert/strict";
import { test } from "node:test";
import { effect, Kyoot, Random } from "../src/index.ts";
import { RANDOM_ID } from "../src/random.ts";
import type { Row } from "../src/index.ts";
import * as Journal from "../src/journal.ts";
import * as Example from "../examples/journal.ts";

const AskId = Symbol("ask");
const Ask = effect<string, string>()(AskId, "ask");
const ConfirmId = Symbol("confirm");
const Confirm = effect<string, boolean>()(ConfirmId, "confirm");
const TidyId = Symbol("tidy");
const Tidy = effect<string, void>()(TidyId, "tidy");
const ReportId = Symbol("report");
const Report = effect<unknown, void>()(ReportId, "report");

// Local stand-ins for the deleted Var/Random modules, built on effect().
// RandFx shares Random's token, so its handlers answer Random.int/next.
const RandFx = effect<void, number>()(RANDOM_ID, "random");

const seeded =
  (seed: number) =>
  <A, S extends Row>(k: Kyoot<A, S>) =>
    Kyoot.defer(() => {
      let s = seed;
      return RandFx.handle(() =>
        Kyoot.sync(() => {
          let t = (s + 0x6d2b79f5) | 0;
          t = Math.imul(t ^ (t >>> 15), t | 1);
          t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
          s = s + 0x6d2b79f5;
          return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        }),
      )(k);
    });

const makeVar = <V, const Id extends string = string>(id: Id) => {
  const getId = Symbol(`var/${id}/get`);
  const getFx = effect<void, V>()(getId, `var/${id}/get`);
  const setId = Symbol(`var/${id}/set`);
  const setFx = effect<V, void>()(setId, `var/${id}/set`);
  const updateId = Symbol(`var/${id}/update`);
  const updateFx = effect<(value: V) => V, void>()(updateId, `var/${id}/update`);
  const run =
    (initial: V) =>
    <A, S extends Row>(
      k: Kyoot<A, S>,
    ): Kyoot<
      readonly [A, V],
      Exclude<
        S,
        | { readonly _id: { readonly _name: `var/${Id}/get` } }
        | { readonly _id: { readonly _name: `var/${Id}/set` } }
        | { readonly _id: { readonly _name: `var/${Id}/update` } }
      >
    > =>
      Kyoot.gen(function* () {
        let value = initial;
        let scoped: Kyoot<A, any> = k as Kyoot<A, any>;
        scoped = getFx.handle(() => Kyoot.succeed(value))(scoped) as Kyoot<A, any>;
        scoped = setFx.handle((v) =>
          Kyoot.sync(() => {
            value = v;
          }),
        )(scoped) as Kyoot<A, any>;
        scoped = updateFx.handle((f) =>
          Kyoot.sync(() => {
            value = f(value);
          }),
        )(scoped) as Kyoot<A, any>;
        const a = yield* scoped;
        return [a, value] as const;
      }) as never;
  return {
    get: getFx(),
    set: setFx,
    update: updateFx,
    intercept: { get: getFx.intercept, set: setFx.intercept, update: updateFx.intercept },
    run,
  };
};

const pending = <T extends { readonly done: boolean }>(step: T) => {
  assert.equal(step.done, false);
  return step as Extract<T, { readonly done: false }>;
};

const order = Kyoot.gen(function* () {
  const items: string[] = [];
  while (true) {
    const item = yield* Ask("item?");
    if (item === "done") break;
    items.push(item);
  }
  const ok = yield* Confirm(`buy ${items.join(", ")}?`);
  return ok ? `bought ${items.join(", ")}` : "cancelled";
});

const restart = (journal: Journal.Entry[]): Journal.Entry[] => JSON.parse(JSON.stringify(journal));

test("journal: a restored step pauses where the old one was and finishes the same way", () => {
  const journal: Journal.Entry[] = [];
  let s: any = Journal.step(order, journal);
  s = s.resume("apple");
  pending(s.resume("pear"));

  const saved = restart(journal);
  assert.equal(saved.length, 2);
  const restored = pending(Journal.step(order, saved));
  assert.equal(restored._id, AskId);
  assert.deepEqual([restored.key, restored.payload], ["ask", "item?"]);
  const confirm = pending((restored as any).resume("done"));
  assert.deepEqual([confirm.key, confirm.payload], ["confirm", "buy apple, pear?"]);
  assert.deepEqual((confirm as any).resume(true), { done: true, value: "bought apple, pear" });
  assert.equal(saved.length, 4);
});

test("journal: a full journal replays to the finished value", () => {
  const journal: Journal.Entry[] = [];
  let s: any = Journal.step(order, journal);
  for (const answer of ["a", "done", false]) s = s.resume(answer);
  assert.deepEqual(s, { done: true, value: "cancelled" });
  assert.deepEqual(Journal.step(order, restart(journal)), { done: true, value: "cancelled" });
});

test("journal: replay answers from the journal, so the host does no work twice", () => {
  const calls: string[] = [];
  const host = (s: any): any => {
    while (!s.done) {
      calls.push(s.key);
      if (calls.length === 2) return s;
      s = s.resume("x");
    }
    return s;
  };
  const journal: Journal.Entry[] = [];
  host(
    Journal.step(
      Ask("first").flatMap(() => Ask("second")),
      journal,
    ),
  );
  calls.length = 0;
  const restored = pending(
    Journal.step(
      Ask("first").flatMap(() => Ask("second")),
      restart(journal),
    ),
  );
  assert.equal(restored.payload, "second");
  assert.deepEqual(calls, []);
});

test("journal: raise is recorded and replayed where the program can catch it", () => {
  const program = Kyoot.gen(function* () {
    try {
      return yield* Ask("n");
    } catch (error) {
      return `caught ${(error as { message: string }).message}`;
    }
  });
  const journal: Journal.Entry[] = [];
  assert.deepEqual(pending(Journal.step(program, journal)).raise({ message: "boom" }), {
    done: true,
    value: "caught boom",
  });
  assert.deepEqual(Journal.step(program, restart(journal)), { done: true, value: "caught boom" });
});

test("journal: a raised Error survives a restart", () => {
  class Declined extends Error {
    override readonly name = "Declined";
    readonly code = 402;
  }
  const program = Kyoot.gen(function* () {
    try {
      return yield* Ask("pay");
    } catch (error) {
      const { name, message, code, cause } = error as Declined;
      // Asking with the error itself checks that a replayed one still compares equal.
      yield* Report(error);
      return [error instanceof Error, name, message, code, (cause as Error).message];
    }
  });
  const journal: Journal.Entry[] = [];
  const declined = new Declined("no funds", { cause: new Error("bank said no") });
  const report = pending(pending(Journal.step(program, journal)).raise(declined));
  const live = (report as any).resume(undefined);
  assert.deepEqual(live.value, [true, "Declined", "no funds", 402, "bank said no"]);
  assert.deepEqual(Journal.step(program, restart(journal)), live);
});

test("journal: an Error field that JSON can't hold is dropped, not fatal to the journal", () => {
  const socket: { self?: unknown } = {};
  socket.self = socket;
  const reset = Object.assign(new Error("reset"), { code: "ECONNRESET", socket, bytes: 5n });
  const program = Kyoot.gen(function* () {
    try {
      return yield* Ask("read");
    } catch (error) {
      return `${(error as Error).message} ${(error as { code: string }).code}`;
    }
  });
  const journal: Journal.Entry[] = [];
  const live = pending(Journal.step(program, journal)).raise(reset);
  assert.deepEqual(live, { done: true, value: "reset ECONNRESET" });
  assert.deepEqual(Journal.step(program, restart(journal)), live);
});

test("journal: changing a payload or an answer later does not rewrite what was recorded", () => {
  const ChatId = Symbol("chat");
  const Chat = effect<{ readonly history: string[] }, { text: string; reads: number }>()(
    ChatId,
    "chat",
  );
  const program = Kyoot.gen(function* () {
    const history: string[] = [];
    while (history.length < 3) {
      const reply = yield* Chat({ history });
      reply.reads++;
      history.push(`${reply.text}${reply.reads}`);
    }
    return history;
  });
  let journal: Journal.Entry[] = [];
  let s: any = Journal.step(program, journal);
  for (const text of ["a", "b", "c"]) {
    s = s.resume({ text, reads: 0 });
    // Replaying in memory first, then saving, is what a request handler does.
    assert.deepEqual(Journal.step(program, journal).done, s.done);
    journal = restart(journal);
    s = Journal.step(program, journal);
  }
  assert.deepEqual(s, { done: true, value: ["a1", "b1", "c1"] });
  assert.deepEqual(
    journal.map((e) => [e.payload, e.kind === "resume" && e.value]),
    [
      [{ history: [] }, { text: "a", reads: 0 }],
      [{ history: ["a1"] }, { text: "b", reads: 0 }],
      [{ history: ["a1", "b1"] }, { text: "c", reads: 0 }],
    ],
  );
});

test("journal: a payload with a bigint in it is compared, not called a divergence", () => {
  const pay = (cents: bigint) => Report({ cents }).map(() => "paid");
  const journal: Journal.Entry[] = [];
  pending(Journal.step(pay(5n), journal)).resume(undefined);
  assert.deepEqual(Journal.step(pay(5n), journal), { done: true, value: "paid" });
  assert.throws(() => Journal.step(pay(6n), journal), Journal.Diverged);
});

test("journal: handler state inside the program is rebuilt by replay", () => {
  const Count = makeVar<number>("count");
  const program = Kyoot.gen(function* () {
    const roll = yield* Random.int(100);
    yield* Count.update((n) => n + roll);
    yield* Ask("pause");
    return yield* Count.get;
  }).pipe(Count.run(0), seeded(7));
  const journal: Journal.Entry[] = [];
  const first: any = pending(Journal.step(program, journal)).resume("x");
  const second: any = Journal.step(program, restart(journal));
  assert.deepEqual(second, first);
});

test("journal: a program that asks something else than recorded throws Diverged", () => {
  const journal: Journal.Entry[] = [];
  pending(Journal.step(order, journal)).resume("apple" as never);
  const changed = Kyoot.gen(function* () {
    return yield* Ask("what to buy?");
  });
  assert.throws(
    () => Journal.step(changed, restart(journal)),
    (e) => e instanceof Journal.Diverged && e.index === 0,
  );
});

test("journal: a replay that gives up runs the program's cleanup and keeps its own error", () => {
  let closed = 0;
  const program = Ask("pen").pipe(Kyoot.ensuring(Kyoot.sync(() => closed++)));
  const journal: Journal.Entry[] = [{ key: "ask", payload: "book", kind: "resume", value: "12" }];
  assert.throws(() => Journal.step(program, journal), Journal.Diverged);
  assert.equal(closed, 1);
  const same = () => {
    throw new Error("bad comparison");
  };
  assert.throws(() => Journal.step(program, journal, { same }), /bad comparison/);
  assert.equal(closed, 2);

  const broken = new Error("cleanup broke");
  const throwing = Ask("pen").pipe(
    Kyoot.ensuring(
      Kyoot.sync(() => {
        throw broken;
      }),
    ),
  );
  assert.throws(
    () => Journal.step(throwing, journal),
    (e) => e instanceof Journal.Diverged && e.cause === broken,
  );
});

test("journal: a program that finishes before the journal ends throws Diverged", () => {
  const journal: Journal.Entry[] = [];
  let s: any = Journal.step(order, journal);
  for (const answer of ["a", "done", true]) s = s.resume(answer);
  assert.throws(
    () => Journal.step(Kyoot.succeed("early"), restart(journal)),
    (e) => e instanceof Journal.Diverged && e.index === 0,
  );
});

test("journal: abandoning a step does not run cleanup, and reusing a step throws", () => {
  const events: string[] = [];
  const program = Ask("n").pipe(Kyoot.ensuring(Kyoot.sync(() => events.push("cleanup"))));
  const a = pending(Journal.step(program));
  a.resume("x");
  assert.deepEqual(events, ["cleanup"]);
  assert.throws(() => a.resume("y"), /already used/);
});

test("journal: cancel runs cleanup, is recorded, and a restore resumes inside the cleanup", () => {
  const program = Kyoot.gen(function* () {
    try {
      return yield* Ask("n");
    } finally {
      yield* Tidy("socket");
    }
  });
  const journal: Journal.Entry[] = [];
  const cleanup = pending(pending(Journal.step(program, journal)).cancel());
  assert.deepEqual([cleanup.key, cleanup.payload], ["tidy", "socket"]);
  assert.deepEqual(
    journal.map((e) => e.kind),
    ["cancel"],
  );
  const restored = pending(Journal.step(program, restart(journal)));
  assert.deepEqual([restored.key, restored.payload], ["tidy", "socket"]);
  assert.deepEqual((restored as any).resume(undefined), { done: true, value: undefined });
});

test("journal: checking _id narrows payload and what resume accepts", () => {
  const journal: Journal.Entry[] = [];
  let s = Journal.step(order, journal);
  for (const item of ["a", "done"]) {
    if (s.done || s._id !== AskId) throw new Error("expected ask");
    // @ts-expect-error ask answers a string
    void (() => s.resume(true));
    s = s.resume(item);
  }
  if (s.done || s._id !== ConfirmId) throw new Error("expected confirm");
  const question: string = s.payload;
  assert.equal(question, "buy a?");
  // @ts-expect-error confirm answers a boolean
  void (() => s.resume("yes"));
  assert.deepEqual(s.resume(true), { done: true, value: "bought a" });
});

test("journal example: an order survives across requests and charges once", () => {
  const id = "test-order";
  assert.deepEqual(Example.request(id), { question: "Add an item, or 'done'" });
  Example.request(id, "book");
  assert.deepEqual(Example.request(id, "done"), { question: "Pay $12 for book?" });
  const before = Example.charges.length;
  const paid = Example.request(id, true);
  assert.ok("result" in paid && paid.result.startsWith("paid, receipt"));
  assert.deepEqual(Example.request(id), paid);
  assert.equal(Example.charges.length, before + 1);
});

test("journal: disposing a pending step cleans up in-memory without mutating the journal", () => {
  const events: string[] = [];
  const program = Kyoot.gen(function* () {
    try {
      return yield* Ask("n");
    } finally {
      events.push("finally");
    }
  });
  const journal: Journal.Entry[] = [];
  pending(Journal.step(program, journal))[Symbol.dispose]();
  assert.deepEqual(events, ["finally"]);
  assert.deepEqual(journal, []);
});
