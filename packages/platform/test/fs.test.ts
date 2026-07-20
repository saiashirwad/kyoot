import assert from "node:assert/strict";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Kyoot } from "kyoot";
import * as Fail from "kyoot/fail";
import type { Op } from "kyoot";
import { FileSystem } from "@kyoot/platform";
import * as Node from "@kyoot/platform/node";
import * as Async from "kyoot/async";

const scenario = (root: string) =>
  Kyoot.gen(function* () {
    yield* FileSystem.mkdir(`${root}/a/b`, { recursive: true });
    yield* FileSystem.writeFile(`${root}/a/b/hello.txt`, "hello");
    yield* FileSystem.appendFile(`${root}/a/b/hello.txt`, " world");
    yield* FileSystem.rename(`${root}/a/b/hello.txt`, `${root}/a/hi.txt`);
    const text = yield* FileSystem.readFile(`${root}/a/hi.txt`);
    const { type, size } = yield* FileSystem.stat(`${root}/a/hi.txt`);
    const listing = yield* FileSystem.readDir(`${root}/a`);
    yield* FileSystem.remove(`${root}/a/b`);
    const removed = !(yield* FileSystem.exists(`${root}/a/b`));
    return { text, type, size, listing: listing.sort(), removed };
  });

const expected = {
  text: "hello world",
  type: "file",
  size: 11,
  listing: ["b", "hi.txt"],
  removed: true,
};

test("the same program runs against the in-memory file system", () => {
  const [result, files] = Kyoot.runSync(scenario("/tmp").pipe(FileSystem.memory(), Fail.orThrow));
  assert.deepEqual(result, expected);
  assert.deepEqual(files, { "/tmp/a/hi.txt": "hello world" });
});

test("and against the real one", async () => {
  const root = await fsp.mkdtemp(join(tmpdir(), "kyoot-"));
  try {
    const result = await Async.runPromise(scenario(root).pipe(Node.fs, Fail.orThrow));
    assert.deepEqual(result, expected);
    assert.equal(await fsp.readFile(`${root}/a/hi.txt`, "utf8"), "hello world");
  } finally {
    await fsp.rm(root, { recursive: true });
  }
});

const seed = { "/d/inner.txt": "1", "/f.txt": "x" };

const code = (k: Kyoot<unknown, FileSystem.Row & { fail: Op<FileSystem.FsError, never> }>) => {
  const r = Kyoot.runSync(k.pipe(FileSystem.memory(seed), Fail.run));
  return r.ok ? "ok" : r.cause._tag === "Fail" ? r.cause.error.code : "defect";
};

test("memory: errors carry codes", () => {
  assert.equal(code(FileSystem.readFile("/nope")), "NotFound");
  assert.equal(code(FileSystem.readFile("/d")), "IsADirectory");
  assert.equal(code(FileSystem.readDir("/f.txt")), "NotADirectory");
  assert.equal(code(FileSystem.mkdir("/d")), "AlreadyExists");
  assert.equal(code(FileSystem.mkdir("/x/y")), "NotFound");
  assert.equal(code(FileSystem.writeFile("/x/y.txt", "")), "NotFound");
  assert.equal(code(FileSystem.remove("/d")), "NotEmpty");
  assert.equal(code(FileSystem.remove("/d", { recursive: true })), "ok");
  assert.equal(code(FileSystem.rename("/d", "/e")), "ok");
});

test("memory: recursive mkdir does not replace a file", () => {
  const r = Kyoot.runSync(
    FileSystem.mkdir("/file", { recursive: true }).pipe(
      FileSystem.memory({ "/file": "x" }),
      Fail.run,
    ),
  );
  assert.ok(!r.ok && r.cause._tag === "Fail");
  assert.equal(r.cause.error.code, "AlreadyExists");
});

test("node: errors carry codes", async () => {
  const r = await Async.runPromise(FileSystem.readFile("/nope/nope").pipe(Node.fs, Fail.run));
  assert.ok(!r.ok && r.cause._tag === "Fail");
  assert.equal(r.cause.error.code, "NotFound");
  assert.equal(r.cause.error.op, "readFile");
});

test("node: exists returns false when a path component is not a directory", async () => {
  const root = await fsp.mkdtemp(join(tmpdir(), "kyoot-"));
  try {
    await fsp.writeFile(`${root}/file`, "x");
    const r = await Async.runPromise(
      FileSystem.exists(`${root}/file/child`).pipe(Node.fs, Fail.orThrow),
    );
    assert.equal(r, false);
  } finally {
    await fsp.rm(root, { recursive: true });
  }
});

for (const destination of ["/d/sub/moved", "/d/sub/../sub/moved"]) {
  test(`memory: rename refuses a directory descendant ${destination}`, () => {
    const initial = { "/d/sub/x": "child", "/d/y": "parent" };
    const [result, files] = Kyoot.runSync(
      FileSystem.rename("/d", destination).pipe(Fail.run, FileSystem.memory(initial)),
    );
    assert.ok(!result.ok && result.cause._tag === "Fail");
    assert.deepEqual(files, initial);
  });
}

for (const [name, initial] of [
  ["file over directory", { "/source": "s", "/destination/y": "d" }],
  ["directory over file", { "/source/x": "s", "/destination": "d" }],
  ["directory over non-empty directory", { "/source/x": "s", "/destination/y": "d" }],
] as const) {
  test(`memory: rename refuses ${name}`, () => {
    const [result, files] = Kyoot.runSync(
      FileSystem.rename("/source", "/destination").pipe(Fail.run, FileSystem.memory(initial)),
    );
    assert.ok(!result.ok && result.cause._tag === "Fail");
    assert.deepEqual(files, initial);
  });
}

test("memory: rename to the same path is a no-op", () => {
  const initial = { "/d/x": "child" };
  const [, files] = Kyoot.runSync(
    Kyoot.gen(function* () {
      yield* FileSystem.rename("/d", "/d/.");
      yield* FileSystem.rename("/d/x", "/d/../d/x");
    }).pipe(Fail.orThrow, FileSystem.memory(initial)),
  );
  assert.deepEqual(files, initial);
});

test("memory: rename replaces an empty directory and a file", () => {
  const [, files] = Kyoot.runSync(
    Kyoot.gen(function* () {
      yield* FileSystem.mkdir("/empty");
      yield* FileSystem.rename("/dir", "/empty");
      yield* FileSystem.rename("/a", "/b");
    }).pipe(Fail.orThrow, FileSystem.memory({ "/dir/x": "1", "/a": "new", "/b": "old" })),
  );
  assert.deepEqual(files, { "/empty/x": "1", "/b": "new" });
});
