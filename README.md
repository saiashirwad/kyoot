# kyoot

Typed algebraic effects for TypeScript, as a research prototype: one open effect row, discharged by handlers, interpreted by interchangeable drivers — synchronous, stepped, journaled, or simulated.

Performing an effect adds it to the program's type; handling it removes it. A program only runs once every effect is interpreted — running with a handler missing is a type error.

## Quick start

```ts
import { effect, Fail, Kyoot } from "kyoot";

const FindUserId = Symbol("db/user");
const FindUser = effect<string, { name: string } | undefined>()(FindUserId, "db/user");

const greet = (id: string) =>
  Kyoot.gen(function* () {
    const user = yield* FindUser(id);
    if (!user) return yield* Fail.fail(`no user ${id}`);
    return `hello ${user.name}`;
  });

const users = new Map([["1", { name: "ada" }]]);

greet("1").pipe(
  FindUser.handle((id) => users.get(id)),
  Fail.run,
  Kyoot.runSync,
); // { ok: true, value: "hello ada" }
```

Each effect is declared in two lines with a const-bound token: the token is the effect's identity at runtime and in its type, and the string is its display name (in traces, journals, and errors). Effects with the same display name but different tokens are different effects.

Handlers can answer with plain return values. The same program can then be interpreted by any driver over the one machine: `Kyoot.runSync`, `Kyoot.step`, `Journal.step`, or `Sim.run` / `Sim.explore`.

## Stepping & journal

`Kyoot.step` pauses at each unhandled effect so a host (UI, server, test harness) can answer it and resume the program directly. `Journal.step(program, journal)` from `kyoot/journal` records each answer so the program can be replayed deterministically across restarts.

## Concurrency & simulation

`Fiber.fork`, `join`, `all`, `race`, and `timeout`, plus `Clock.sleep`, are ordinary effects on the same machine. `kyoot/sim` runs a program and its ordinary handlers on a deterministic, seeded scheduler with virtual time: in the tickets example, two buyers race for the last ticket via `Fiber.all`, and `Sim.explore` searches seeds for an oversell, shrinking any failing schedule — `Sim.run` replays a schedule exactly.

## Modules

| Import          | What it provides                                                                                                                                                                                                                                                                                                                        |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kyoot`         | `Kyoot` (`gen`, `succeed`, `sync`, `ensuring`, `catchDefect`, `defer`, `isKyoot`, `step`, `runSync`), `effect`, `Fail` (`fail`, `catchAll`, `catchTag`, `mapError`, `retry`, `run`, `orThrow`), `Fiber` (`fork`, `join`, `wait`, `interrupt`, `yieldNow`, `all`, `race`, `timeout`), `Clock` (`sleep`, `now`), `Random` (`next`, `int`) |
| `kyoot/journal` | `step` — record/replay over a journal                                                                                                                                                                                                                                                                                                   |
| `kyoot/sim`     | `run`, `explore` — deterministic scheduler, race search and shrink                                                                                                                                                                                                                                                                      |

## Development

Requires Node 22.18+.

```sh
pnpm install
node packages/kyoot/examples/sim/tickets.ts
pnpm check
```

MIT licensed. See [LICENSE](LICENSE).
