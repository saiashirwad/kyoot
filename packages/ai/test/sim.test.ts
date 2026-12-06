import assert from "node:assert/strict";
import { test } from "node:test";
import * as Emit from "kyoot/emit";
import * as Fail from "kyoot/fail";
import { Async, Clock } from "kyoot/async";
import * as Sim from "kyoot/sim";
import { AI, Model, type Completion } from "@kyoot/ai";

// The model is an ordinary effect (ai/model): a provider handles it in production, and an ordinary
// handler using Clock.sleep fakes it in virtual time under Sim.run.
const agent = Async.timeout(30_000, AI.ask("Will it rain?").pipe(Emit.discard)).pipe(Fail.run);
const model = (ms: number) =>
  Model.handle(() => Clock.sleep(ms).map((): Completion => ({ text: "Yes.", toolCalls: [] })));

test("sim: a handler answers ai/model, and a slow model times out in virtual time", () => {
  const fast = Sim.run(agent.pipe(model(1_200)), { seed: 0 });
  assert.deepEqual(fast.exit, { ok: true, value: { ok: true, value: "Yes." } });
  assert.equal(fast.now, 1_200);

  const slow = Sim.run(agent.pipe(model(60_000)), { seed: 0 });
  assert.ok(slow.exit.ok && !slow.exit.value.ok && slow.exit.value.cause._tag === "Fail");
  assert.equal(slow.now, 30_000);
});
