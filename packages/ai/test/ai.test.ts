import assert from "node:assert/strict";
import { test } from "node:test";
import { effect, Kyoot } from "kyoot";
import * as Emit from "kyoot/emit";
import * as Fail from "kyoot/fail";
import type { Op } from "kyoot";
import { z } from "zod";
import {
  AI,
  Events,
  Model,
  TooManyRounds,
  Tool,
  type Completion,
  type Request,
  type ToolInvocation,
} from "@kyoot/ai";

type Expect<T extends true> = T;
type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type RowOf<K> = K extends Kyoot<any, infer S> ? S : never;

const Calc = effect<{ expression: string }, number>()("calc");
const calc = Tool("calc", "arithmetic", z.object({ expression: z.string() }), Calc);
const emitting = Tool("emitting", "emits numbers", z.object({}), () => Emit.value(1));
const emittingAsk = AI.ask("emit", { tools: [emitting] });
type _emittingRow = Expect<Equal<RowOf<typeof emittingAsk>["emit"], Op<number, void>>>;
type _eventRow = Expect<Equal<RowOf<typeof emittingAsk>["ai/event"], Op<Events.Event, void>>>;
const evaluate = Calc.handle(({ expression }) => (expression === "2+2" ? 4 : NaN));

const call = (name: string, args: object): Completion => ({
  text: "",
  toolCalls: [{ id: "1", name, arguments: JSON.stringify(args) }],
});
const say = (text: string, usage?: Completion["usage"]): Completion => ({
  text,
  toolCalls: [],
  usage,
});

const scripted = (script: readonly Completion[], seen: Request[] = []) =>
  Kyoot.perRun(() => {
    let i = 0;
    return Model.handle((req) => {
      seen.push(req);
      return script[Math.min(i++, script.length - 1)]!;
    });
  });

test("ask: runs tool calls as effects and feeds results back", () => {
  const seen: Request[] = [];
  const answer = Kyoot.runSync(
    AI.ask("what is 2+2?", { tools: [calc] }).pipe(
      scripted([call("calc", { expression: "2+2" }), say("it is 4")], seen),
      evaluate,
      Events.discard,
      Fail.orThrow,
    ),
  );
  assert.equal(answer, "it is 4");
  assert.deepEqual(
    seen[0]!.tools?.map((t) => t.name),
    ["calc"],
  );
  assert.deepEqual(seen[1]!.messages.at(-1), { role: "tool", toolCallId: "1", content: "4" });
});

test("gen: decodes the answer tool, sending bad arguments back", () => {
  const seen: Request[] = [];
  const Answer = z.object({ value: z.number() });
  const answer = Kyoot.runSync(
    AI.gen(Answer, "2+2?").pipe(
      scripted([call("answer", { value: "four" }), call("answer", { value: 4 })], seen),
      Events.discard,
      Fail.orThrow,
    ),
  );
  assert.deepEqual(answer, { value: 4 });
  assert.equal(seen[0]!.toolChoice, "required");
  assert.match((seen[1]!.messages.at(-1) as { content: string }).content, /expected number/);
});

test("ask: gives up with TooManyRounds", () => {
  const r = Kyoot.runSync(
    AI.ask("loop", { tools: [calc], rounds: 2 }).pipe(
      scripted([call("calc", { expression: "1" })]),
      evaluate,
      Events.discard,
      Fail.run,
    ),
  );
  assert.ok(!r.ok && r.cause._tag === "Fail" && r.cause.error instanceof TooManyRounds);
});

test("threads keep scoped history; agents compose as tools and are replayable", () => {
  const critic = AI.thread("critic", { system: "You critique." });
  const consult = Tool("critic", "ask the critic", z.object({ draft: z.string() }), ({ draft }) =>
    critic.ask(draft).pipe(scripted([say("too long")])),
  );
  const writer = AI.thread("writer", { tools: [consult] });
  const seen: Request[] = [];
  const program = Kyoot.gen(function* () {
    yield* writer.ask("write a haiku");
    return yield* writer.ask("shorter");
  }).pipe(
    Model.usage,
    writer.run(),
    critic.run(),
    scripted(
      [call("critic", { draft: "roses are red" }), say("ok", { input: 3, output: 1 })],
      seen,
    ),
    Events.discard,
    Fail.orThrow,
  );
  const [[[answer, usage], writerMessages], criticMessages] = Kyoot.runSync(program);
  assert.equal(answer, "ok");
  assert.deepEqual(usage, { input: 6, output: 2 });
  assert.equal(criticMessages.length, 2);
  assert.equal(writerMessages.length, 6);
  assert.equal(seen.at(-1)!.messages.length, 5);

  // Re-running the same program starts with fresh history
  const [[[, usage2], writerMessages2], criticMessages2] = Kyoot.runSync(program);
  assert.deepEqual(usage2, { input: 6, output: 2 });
  assert.equal(criticMessages2.length, 2);
  assert.equal(writerMessages2.length, 6);
});

test("model config: options and Model.with layer system, temperature, and model", () => {
  const seen: Request[] = [];
  Kyoot.runSync(
    AI.ask("hi", { system: "inner", temperature: 0.9, model: "fast" }).pipe(
      Model.with({ system: "outer", temperature: 0 }),
      scripted([say("hey")], seen),
      Events.discard,
      Fail.orThrow,
    ),
  );
  assert.deepEqual(
    seen[0]!.messages.map((m) => m.content),
    ["outer", "inner", "hi"],
  );
  assert.equal(seen[0]!.temperature, 0);
  assert.equal(seen[0]!.model, "fast");
});

test("events: text from the provider, calls and results from the loop", () => {
  const events: Events.Event[] = [];
  Kyoot.runSync(
    AI.ask("2+2?", { tools: [calc] }).pipe(
      Kyoot.perRun(() => {
        let i = 0;
        return Model.handle(() =>
          Events.emit({ type: "text", text: "hm" }).map(() =>
            i++ === 0 ? call("calc", { expression: "2+2" }) : say("4"),
          ),
        );
      }),
      evaluate,
      Events.handle((e) => {
        events.push(e);
      }),
      Fail.orThrow,
    ),
  );
  assert.deepEqual(
    events.map((e) => (e.type === "text" ? e.text : e.type === "call" ? e.call.name : e.content)),
    ["hm", "calc", "4", "hm"],
  );
});

test("aroundTool intercepts tool dispatch with typed effects", () => {
  const Approve = effect<ToolInvocation, boolean>()("approve");
  const seen: Request[] = [];
  const program = AI.ask("2+2?", {
    tools: [calc],
    *aroundTool(call, next) {
      return (yield* Approve(call)) ? yield* next(call.args) : { denied: true };
    },
  }).pipe(
    scripted([call("calc", { expression: "2+2" }), say("done")], seen),
    evaluate,
    Events.discard,
    Fail.orThrow,
  );
  const result = (content: string) => ({ role: "tool", toolCallId: "1", content });
  Kyoot.runSync(program.pipe(Approve.handle(() => false)));
  assert.deepEqual(seen[1]!.messages.at(-1), result('{"denied":true}'));
  Kyoot.runSync(program.pipe(Approve.handle(({ tool }) => tool === "calc")));
  assert.deepEqual(seen[3]!.messages.at(-1), result("4"));
});

test("a tool's typed failure goes back to the model, not up the stack", () => {
  const seen: Request[] = [];
  const flaky = Tool("flaky", "fails", z.object({}), () => Fail.fail({ _tag: "Boom" }));
  const answer = Kyoot.runSync(
    AI.ask("try", { tools: [flaky] }).pipe(
      scripted([call("flaky", {}), say("it failed")], seen),
      Events.discard,
      Fail.orThrow,
    ),
  );
  assert.equal(answer, "it failed");
  assert.equal((seen[1]!.messages.at(-1) as { content: string }).content, 'error: {"_tag":"Boom"}');
});

test("void tools produce string receipts", () => {
  const seen: Request[] = [];
  const noop = Tool("noop", "no result", z.object({}), () => {});
  Kyoot.runSync(
    AI.ask("go", { tools: [noop] }).pipe(
      scripted([call("noop", {}), say("done")], seen),
      Events.discard,
      Fail.orThrow,
    ),
  );
  assert.deepEqual(seen[1]!.messages.at(-1), { role: "tool", toolCallId: "1", content: "null" });
});

test("structured output rejects a tool named answer before running it", () => {
  let executions = 0;
  const answer = Tool("answer", "collision", z.object({}), () => ++executions);
  assert.throws(
    () =>
      Kyoot.runSync(
        AI.gen(z.object({}), "go", { tools: [answer] }).pipe(
          scripted([call("answer", {})]),
          Events.discard,
          Fail.orThrow,
        ),
      ),
    /reserved/,
  );
  assert.equal(executions, 0);
});
