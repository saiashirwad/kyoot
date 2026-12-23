import { Clock, effect, Fail, Fiber, Kyoot, op, type Row } from "kyoot";
import * as Sim from "kyoot/sim";

type Lost = { readonly _tag: "Lost"; readonly part: string };

const Net = effect("net", { fetch: op<string, string, Lost>() });
const Disk = effect("disk", { create: op<string>(), remove: op<string>(), join: op<string[]>() });

const part = (name: string) => Disk.create(name).flatMap(() => Net.fetch(name).map(() => name));

export const download = (names: readonly string[]) =>
  Fiber.all(names.map(part), { concurrency: 2, names })
    .flatMap((parts) => Disk.join(parts))
    .pipe(
      Kyoot.ensuring(function* () {
        for (const name of names) yield* Disk.remove(name);
      }),
    );

export const careless = (names: readonly string[]) =>
  Kyoot.gen(function* () {
    const parts = yield* Fiber.all(names.map(part), { concurrency: 2, names });
    yield* Disk.join(parts);
    for (const name of names) yield* Disk.remove(name);
  });

export const withDisk = <A, S extends Row>(program: Kyoot<A, S>, lost?: string) =>
  Kyoot.defer(() => {
    const disk = new Set<string>();
    return program.pipe(
      Net.fetch.handle(function* (name) {
        yield* Clock.sleep(10);
        return name === lost ? yield* Fail.fail<Lost>({ _tag: "Lost", part: name }) : name;
      }),
      Disk.handle({
        create: (name) => {
          disk.add(name);
        },
        remove: (name) => {
          disk.delete(name);
        },
        join: () => {
          disk.add("file");
        },
      }),
      Fail.run,
      (k) => k.map(({ ok }) => ({ ok, disk: [...disk].sort() })),
    );
  });

type Result = { readonly ok: boolean; readonly disk: readonly string[] };

export const nothingLeft: Sim.Check<Result, unknown> = ({ exit }) => {
  if (!exit.ok) return false;
  const { ok, disk } = exit.value;
  return disk.join() === (ok ? "file" : "") || `left behind: ${disk.join(", ")}`;
};

if (import.meta.main) {
  const names = ["a", "b"];
  for (const [title, program] of [
    ["careless", careless(names)],
    ["download", download(names)],
  ] as const) {
    const all = Sim.exhaust(withDisk(program, "b"), { check: nothingLeft });
    if (all.ok) console.log(`${title}: nothing left in any of ${all.runs} schedules`);
    else console.log(`${title}: ${all.reason}\n${Sim.format(all.result.trace)}\n`);
  }
}
