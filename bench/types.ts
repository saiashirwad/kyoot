// How long TypeScript takes to check programs built on kyoot. Run it before and after a change to
// the types. The programs are laid out like an application, in modules of 20: put everything in one
// file, and what you measure is how TypeScript looks up a `const` in a long file.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const RUNS = 9;
const PER_MODULE = 20;
const PER_EFFECT = 8;
const kyoot = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const tsc = fileURLToPath(new URL("../node_modules/.bin/tsc", import.meta.url));

const range = (n: number) => Array.from({ length: n }, (_, i) => i);
const effectOf = (op: number) => `e${Math.floor(op / PER_EFFECT)}`;
const moduleOf = (program: number) => `m${Math.floor(program / PER_MODULE)}`;
const perform = (op: number) => `x += yield* ${effectOf(op)}.op${op}(x);`;

/** `programs` programs that perform three of `ops` ops each, and run up to `nested` earlier ones. */
const application = (programs: number, ops: number, nested: number, main: string) => {
  const effects = range(ops / PER_EFFECT).map((e) => `e${e}`);
  const members = (e: number, text: (op: number) => string) =>
    `{ ${range(PER_EFFECT)
      .map((i) => text(e * PER_EFFECT + i))
      .join(", ")} }`;
  const files: Record<string, string> = {
    "effects.ts": [
      `import { effect, op } from ${JSON.stringify(kyoot)};`,
      ...effects.map(
        (name, e) =>
          `export const ${name} = effect("${name}", ${members(e, (op) => `op${op}: op<number, number>()`)});`,
      ),
    ].join("\n"),
  };
  const uses = `import { ${effects.join(", ")} } from "./effects.ts";`;
  for (const module of new Set(range(programs).map(moduleOf))) {
    const own = range(programs).filter((i) => moduleOf(i) === module);
    const runs = (i: number) =>
      [i - 1 - (i % 5), i - 3 - (i % 11)].filter((k) => k >= 0).slice(0, nested);
    const others = new Set(own.flatMap(runs).filter((k) => moduleOf(k) !== module));
    files[`${module}.ts`] = [
      `import { Kyoot } from ${JSON.stringify(kyoot)};`,
      uses,
      ...[...others].map((k) => `import { p${k} } from "./${moduleOf(k)}.ts";`),
      ...own.map((i) => {
        const performed = [i, i * 7 + 1, i * 13 + 5].map((op) => perform(op % ops));
        const ran = runs(i).map((k) => `x += yield* p${k}(x);`);
        return `export const p${i} = (x: number) => Kyoot.gen(function* () { ${[...performed, ...ran].join(" ")} return x; });`;
      }),
    ].join("\n");
  }
  const handled = effects.map(
    (name, e) => `${name}.handle(${members(e, (op) => `op${op}: (n) => n + 1`)})`,
  );
  const pipes = range(Math.ceil(handled.length / 7)).map(
    (i) => `.pipe(${handled.slice(i * 7, i * 7 + 7).join(", ")})`,
  );
  files["main.ts"] = [
    `import { Kyoot } from ${JSON.stringify(kyoot)};`,
    uses,
    ...range(Math.ceil(programs / PER_MODULE)).map((m) => `import * as m${m} from "./m${m}.ts";`),
    `const main = (x: number) => Kyoot.gen(function* () { ${main} return x; });`,
    `export const result: number = Kyoot.runSync(main(1)${pipes.join("")});`,
  ].join("\n");
  return files;
};

const applications = {
  "3,000 small programs over 48 ops": application(
    3_000,
    48,
    2,
    `x += yield* ${moduleOf(2_999)}.p2999(x);`,
  ),
  "a router over 600 programs and 400 ops": application(
    600,
    400,
    0,
    `switch (x) { ${range(600)
      .map((i) => `case ${i}: return yield* ${moduleOf(i)}.p${i}(x);`)
      .join(" ")} }`,
  ),
  "one program that performs 400 ops": application(1, 400, 0, range(400).map(perform).join(" ")),
};

const compilerOptions = {
  target: "es2022",
  module: "nodenext",
  lib: ["es2022", "esnext.disposable"],
  strict: true,
  noEmit: true,
  allowImportingTsExtensions: true,
  skipLibCheck: true,
  types: [],
};

const root = mkdtempSync(join(tmpdir(), "kyoot-types-"));
try {
  for (const [name, files] of Object.entries(applications)) {
    const dir = join(root, name.replace(/\W+/g, "-"));
    mkdirSync(dir);
    writeFileSync(join(dir, "package.json"), '{ "type": "module" }');
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({ compilerOptions, files: ["main.ts"] }),
    );
    for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
    const times: number[] = [];
    let instantiations = "";
    for (let run = 0; run < RUNS; run++) {
      const { stdout, status } = spawnSync(
        tsc,
        ["-p", dir, "--extendedDiagnostics", "--singleThreaded"],
        {
          encoding: "utf8",
        },
      );
      if (status !== 0) throw new Error(stdout);
      times.push(Number(/Check time:\s+([\d.]+)s/.exec(stdout)![1]) * 1_000);
      instantiations = /Instantiations:\s+(\d+)/.exec(stdout)![1]!;
    }
    const median = times.sort((a, b) => a - b)[RUNS >> 1]!;
    console.log(
      `${name.padEnd(40)} ${`${median.toFixed(0)}ms`.padStart(6)} ${instantiations.padStart(8)} instantiations`,
    );
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
