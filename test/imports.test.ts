import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { test } from "node:test";

const src = resolve(import.meta.dirname, "../src");

/** Everything a module imports, directly or through others. */
const importsOf = (entry: string) => {
  const files = [resolve(src, entry)];
  const packages = new Set<string>();
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    for (const [, path] of source.matchAll(/^(?:import|export)\b[^"=]*\bfrom "([^"]+)";$/gm)) {
      if (!path!.startsWith(".")) packages.add(path!);
      else if (!files.includes(resolve(dirname(file), path!)))
        files.push(resolve(dirname(file), path!));
    }
  }
  return { files: files.map((file) => relative(src, file)), packages: [...packages] };
};

test("kyoot comes without the journal or the simulator, and nothing needs a package", () => {
  const { files } = importsOf("index.ts");
  assert.ok(files.includes("machine.ts"), "found what it does import");
  assert.deepEqual(
    files.filter((file) => /^(sim|journal|snapshot|show)/.test(file)),
    [],
  );
  for (const entry of ["index.ts", "journal.ts", "sim/index.ts"]) {
    assert.deepEqual(importsOf(entry).packages, []);
  }
});
