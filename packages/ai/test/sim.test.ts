import assert from "node:assert/strict";
import { test } from "node:test";
import * as Fail from "kyoot/fail";
import * as Clock from "kyoot/clock";
import * as Fiber from "kyoot/fiber";
import * as Sim from "kyoot/sim";
import { AI, Events, Model, type Completion } from "@kyoot/ai";

const agent = Fiber.timeout(30_000, AI.ask("Will it rain?").pipe(Events.discard)).pipe(Fail.run);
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
