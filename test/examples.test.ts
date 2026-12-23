import assert from "node:assert/strict";
import { test } from "node:test";
import { scripted, wake, type Store } from "../examples/agent.ts";
import { careless, download, nothingLeft, withDisk } from "../examples/download.ts";
import { flaky, patient, runAsync, simulated, withServer } from "../examples/runtime.ts";
import { Clock, Kyoot } from "../src/index.ts";
import * as Sim from "../src/sim/index.ts";

test("agent: waits for a person across restarts, and does nothing twice", async () => {
  const log: string[] = [];
  const store: Store = new Map();
  const ask = (approved?: boolean) => wake(store, scripted(log), "It broke", approved);
  const waiting = { waitingFor: { tool: "refund", input: "$40" } };
  assert.deepEqual([await ask(), await ask()], [waiting, waiting]);
  assert.deepEqual(log, ["model", "lookup", "model"]);
  const done = { said: "The refund: $40 sent back." };
  assert.deepEqual([await ask(true), await ask()], [done, done]);
  assert.deepEqual(log.splice(3), ["refund", "model"]);
});

test("agent: doesn't do what a person said no to, and hears about a tool that isn't there", async () => {
  const log: string[] = [];
  const store: Store = new Map();
  await wake(store, scripted(log), "It broke");
  const refused = await wake(store, scripted(log), "It broke", false);
  assert.deepEqual(refused, { said: "The refund: a person said no." });
  assert.ok(!log.includes("refund"));

  const { model } = scripted(log);
  const without = await wake(new Map(), { model, tools: {} }, "It broke");
  assert.deepEqual(without, { said: "The refund: error: no tool 'lookup'." });
});

test("download: leaves nothing behind in any schedule, where the careless one does", () => {
  const names = ["a", "b"];
  const check = nothingLeft;
  assert.equal(Sim.exhaust(withDisk(careless(names), "b"), { check }).ok, false);
  for (const lost of [undefined, "a", "b"]) {
    const all = Sim.exhaust(withDisk(download(names), lost), { check });
    assert.ok(all.ok && all.complete, `lost ${lost}`);
  }
});

test("runtime: a program does the same for real as in the simulator", async () => {
  const log: string[] = [];
  const { exit } = simulated(flaky(2), log);
  assert.deepEqual(exit, { ok: true, value: "hello" });
  await withServer(flaky(2), async (url) => {
    assert.equal(await runAsync(patient(url, log)), "hello");
  });
  assert.deepEqual(log, ["closed", "closed"]);
});

test("runtime: an abort stops the program, but waits for its cleanup", async () => {
  const log: string[] = [];
  const program = Clock.sleep(60_000).pipe(
    Kyoot.ensuring(() => Clock.sleep(5).map(() => log.push("closed"))),
  );
  const stop = new AbortController();
  const running = runAsync(program, stop.signal);
  stop.abort(new Error("enough"));
  await assert.rejects(running, /enough/);
  assert.deepEqual(log, ["closed"]);
});

test("runtime: what the program throws comes out, and what a request throws goes in", async () => {
  const broken = Clock.now().map((): never => {
    throw new Error("bug");
  });
  await assert.rejects(runAsync(broken), /bug/);
  const caught = patient("not a url", []).pipe(Kyoot.catchDefect(() => "caught"));
  assert.equal(await runAsync(caught), "caught");
});
