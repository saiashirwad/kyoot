import assert from "node:assert/strict";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Kyoot } from "kyoot";
import * as Fail from "kyoot/fail";
import { Async, Clock, runPromise } from "kyoot/async";
import * as Sim from "kyoot/sim";
import { FileSystem, Memory } from "@kyoot/platform";
import * as Node from "@kyoot/platform/node";

// Two fibers read and append to one file. The same program runs on the real file system and under
// the simulator, with ordinary Memory.fs / FileSystem handlers.
const copyTwice = (from: string, to: string) =>
  Async.all(
    [0, 1].map(() =>
      Kyoot.gen(function* () {
        const text = yield* FileSystem.readFile(from);
        yield* FileSystem.appendFile(to, text);
      }),
    ),
  ).pipe(Fail.orThrow);

test("fs effects: Memory.fs handles them in sim, Node.fs handles them live", async () => {
  const slowRead = FileSystem.intercept({
    readFile: (p, next) => Clock.sleep(2).flatMap(() => next(p)),
  });
  const r = Sim.run(copyTwice("/in", "/out").pipe(slowRead, Memory.fs({ "/in": "ab" })), {
    seed: 3,
  });
  assert.ok(r.exit.ok);
  const [, files] = r.exit.value;
  assert.equal(files["/out"], "abab");

  const root = await fsp.mkdtemp(join(tmpdir(), "kyoot-sim-"));
  try {
    await fsp.writeFile(join(root, "in"), "ab");
    await runPromise(copyTwice(join(root, "in"), join(root, "out")).pipe(Node.fs));
    assert.equal(await fsp.readFile(join(root, "out"), "utf8"), "abab");
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("fs effects: Memory.fs fails with a typed FsError the program catches in sim", () => {
  const readOr = (path: string) =>
    FileSystem.readFile(path).pipe(
      Fail.catchAll((e: FileSystem.FsError) => Kyoot.succeed(`${e.code}:${e.path}`)),
    );
  const caught = Sim.run(
    Async.all([readOr("/nope"), readOr("/yes")]).pipe(Fail.orThrow, Memory.fs({ "/yes": "data" })),
    { seed: 1 },
  );
  assert.ok(caught.exit.ok);
  assert.deepEqual(caught.exit.value[0], ["NotFound:/nope", "data"]);
  // Uncaught, it surfaces as the program's typed failure, not a defect.
  const failed = Sim.run(FileSystem.readFile("/nope").pipe(Memory.fs({})), { seed: 1 });
  assert.ok(!failed.exit.ok && failed.exit.cause._tag === "Fail");
  assert.ok(failed.exit.cause.error instanceof FileSystem.FsError);
});
