// Forking a program and joining it right away is the same as running it: for every small program,
// and not only for random ones. An `outer` around an `inner` around a `leaf`, with a `cleanup`.
import { effect, Fail, Fiber, Kyoot, op } from "../src/index.ts";
import { run } from "../src/sim/scheduler.ts";

type Leaf =
  | "value"
  | "fails"
  | "throws"
  | "ends"
  | "asks"
  | "asks and is failed"
  | "asks and it throws";
type Around =
  | "nothing"
  | "catches"
  | "catches defects"
  | "control"
  | "control that fails"
  | "finally";
type Cleanup = "logs" | "fails" | "throws" | "ends";
type Forked = "leaf" | "inner" | "outer" | "cleanup" | "all";

// Chosen one at a time: TLA-ts 0.0.24 doesn't get past listing them all as places to start from.
let chosen = 0;
let leaf: Leaf = "value";
let inner: Around = "nothing";
let outer: Around = "nothing";
let cleanup: Cleanup = "logs";
let forked: Forked = "leaf";
export const chooseLeaf = (to: Leaf) => {
  if (chosen !== 0) return;
  leaf = to;
  chosen = 1;
};
export const chooseInner = (to: Around) => {
  if (chosen !== 1) return;
  inner = to;
  chosen = 2;
};
export const chooseOuter = (to: Around) => {
  if (chosen !== 2) return;
  outer = to;
  chosen = 3;
};
export const chooseCleanup = (to: Cleanup) => {
  if (chosen !== 3) return;
  cleanup = to;
  chosen = 4;
};
export const chooseForked = (to: Forked) => {
  if (chosen !== 4) return;
  forked = to;
  chosen = 5;
};

const Ask = effect("ask", { end: op<string, never>(), get: op<string, string, string>() });

const outcome = (fork: (part: Kyoot<any, any>, name: string) => Kyoot<any, any>): string => {
  const log: string[] = [];
  const leaves = (): Kyoot<any, any> => {
    switch (leaf) {
      case "value":
        return Kyoot.succeed("value");
      case "fails":
        return Fail.fail("failed");
      case "throws":
        return Kyoot.defer((): never => {
          throw "threw";
        });
      case "ends":
        return Ask.end("ended");
      case "asks":
        return Ask.get("value");
      case "asks and is failed":
        return Ask.get("fail").pipe(Fail.catchAll((e) => `caught ${e} at the op`));
      case "asks and it throws":
        return Ask.get("throw");
    }
  };
  const cleans = (name: string): Kyoot<any, any> => {
    log.push(`cleanup ${name}`);
    switch (cleanup) {
      case "logs":
        return Kyoot.succeed(undefined);
      case "fails":
        return Fail.fail(`${name} cleanup failed`);
      case "throws":
        return Kyoot.defer((): never => {
          throw `${name} cleanup threw`;
        });
      case "ends":
        return Ask.end(`${name} cleanup ended`);
    }
  };
  const around = (kind: Around, name: string, k: Kyoot<any, any>): Kyoot<any, any> => {
    switch (kind) {
      case "nothing":
        return k;
      case "catches":
        return k.pipe(Fail.catchAll((e) => `${name} caught ${e}`));
      case "catches defects":
        return k.pipe(Kyoot.catchDefect((e) => `${name} caught ${e}`));
      case "control":
        return k.pipe(Ask.end.control((by) => `${name} ended by ${by}`));
      case "control that fails":
        return k.pipe(Ask.end.control((by) => Fail.fail(`${name} failed, by ${by}`)));
      case "finally":
        return k.pipe(Kyoot.ensuring(() => fork(cleans(name), "cleanup")));
    }
  };
  const one = around(inner, "inner", fork(leaves(), "leaf"));
  const two = around(outer, "outer", fork(one, "inner"));
  const program = fork(two, "outer").pipe(
    Ask.get.control((what, resume) =>
      resume.with(
        what === "fail"
          ? Fail.fail("no")
          : what === "throw"
            ? Kyoot.defer((): never => {
                throw "answer threw";
              })
            : Kyoot.succeed(what),
      ),
    ),
    Ask.end.control((by) => `ended by ${by}`),
    Fail.run,
  );
  const { exit } = run(program as any, { seed: 0, maxSteps: 500 });
  return JSON.stringify([exit, log]);
};

const verdict = () =>
  chosen < 5 ||
  outcome((part) => part) ===
    outcome((part, name) =>
      forked === "all" || forked === name ? Fiber.fork(part).flatMap(Fiber.join) : part,
    )
    ? "same"
    : "different";
export const forkAndJoinChangesNothing = () => verdict() === "same";
