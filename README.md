# kyoot

Typed algebraic effects for TypeScript.

- **One open effect model.** Errors, dependencies, state, streams, resources, time, and concurrency are all uniform effects in a single extensible row — no fixed error or context channels.
- **Discharged by type.** Performing an effect adds it to the program's type; handling it removes it. A program only runs once every effect is interpreted.
- **Swappable interpreters.** Because execution itself is just interpretation, the same program runs synchronously (`Kyoot.runSync`), on promises and fibers (`Async.runPromise`), suspended one effect at a time or replayed from a log (`Kyoot.step` / `Journal.step`), or on a deterministic scheduler that searches for races (`Sim.explore`).

## Quick start

```ts
import { effect, Kyoot } from "kyoot";
import * as Fail from "kyoot/fail";
import * as Log from "kyoot/log";

const FindUser = effect<string, { name: string } | undefined>()("db/user");

const greet = (id: string) =>
  Kyoot.gen(function* () {
    const user = yield* FindUser(id);
    if (!user) return yield* Fail.fail(`no user ${id}`);
    yield* Log.info(`greeting ${user.name}`);
    return `hello ${user.name}`;
  });

const users = new Map([["1", { name: "ada" }]]);

greet("1").pipe(
  FindUser.handle((id) => users.get(id)),
  Log.print,
  Fail.run,
  Kyoot.runSync,
); // { ok: true, value: "hello ada" }
```

Running `greet` with any handler missing is a type error. Group related effects with `service`:

```ts
import { effect, service } from "kyoot";

const Db = service("db", {
  get: effect<string, number>(),
  set: effect<{ key: string; value: number }, void>(),
});
```

Every effect (and service) provides:

- `handle(f)` — answer directly with a value, a `Kyoot` program, or a generator (wrap with `Kyoot.perRun(() => ...)` for fresh state per run).
- `control(f)` — `(payload, resume)` for handlers that abort or wrap the continuation.
- `intercept(f)` — `(payload, next)` to observe, rewrite, or deny an effect before passing it on.
- `collect` / `discard` — available directly on `void`-answering effects.

## Stepping & durable replay

`Kyoot.step` pauses at each unhandled effect so a host (UI, server, test harness) can drive the program directly. Checking `step.key` narrows `step.payload` and `step.resume`.

```ts
let step = Kyoot.step(order);
while (!step.done) {
  switch (step.key) {
    case "ui/ask":
      step = step.resume(await prompt(step.payload));
      break;
    case "payments/charge":
      step = step.resume(await payments.charge(step.payload.cents));
      break;
  }
}
```

Use `Journal.step(program, journal)` from `kyoot/journal` to record each answer and replay deterministically across restarts ([`step.ts`](packages/kyoot/examples/step.ts), [`journal.ts`](packages/kyoot/examples/journal.ts)).

## Concurrency & simulation

`Fiber.fork`, `join`, `all`, `race`, `timeout`, and `Clock.sleep` are simulable effects. `Async.runPromise` runs them on real fibers and timers; handlers cross forks automatically.

```ts
const both = Fiber.all([buyTicket("alice"), buyTicket("bob")]);
await Async.runPromise(both.pipe(liveDb));
```

`kyoot/sim` runs the exact same program — with ordinary Kyoot handlers — on a seeded scheduler with virtual time, finding and shrinking race conditions ([`examples/sim/tickets.ts`](packages/kyoot/examples/sim/tickets.ts)):

```ts
const found = Sim.explore(withStore(both), { seeds: 1000, check: noOversell });
```

```text
main   fork alice
       fork bob
       join alice
alice  db/get "tickets"
       payments/charge {"fan":"alice","cents":9900}
bob    db/get "tickets"
       payments/charge {"fan":"bob","cents":9900}
       db/set {"key":"tickets","value":0}
       done: ok
alice  db/set {"key":"tickets","value":0}
       done: ok
main   join bob
       done: ok ["alice: got a ticket","bob: got a ticket"]
```

Replay any schedule exactly with `Sim.run(program, { seed, strategy: Sim.replay(choices) })`.

## Modules

| Import           | What it provides                                                                              |
| ---------------- | --------------------------------------------------------------------------------------------- |
| `kyoot`          | `Kyoot` (`gen`, `defer`, `perRun`, `ensuring`, `catchDefect`, `step`, …), `effect`, `service` |
| `kyoot/fail`     | `fail`, `catchAll`, `catchTag`, `mapError`, `retry`, `run`, `orThrow`                         |
| `kyoot/emit`     | `value`, `fromIterable`, `collect`, `forEach`, `discard`                                      |
| `kyoot/env`      | `tag` (yieldable dependency), `provide`                                                       |
| `kyoot/var`      | `tag` (scoped state: `get`, `set`, `update`, `run`)                                           |
| `kyoot/log`      | `debug`, `info`, `warn`, `error`, `print`, `collect`, `discard`                               |
| `kyoot/random`   | `next`, `int`, `live`, `seeded`                                                               |
| `kyoot/resource` | `acquire(open, close)`, `run`                                                                 |
| `kyoot/clock`    | `sleep`, `now`, `intercept`, `virtual`                                                        |
| `kyoot/fiber`    | `fork`, `join`, `wait`, `interrupt`, `yieldNow`, `all`, `race`, `timeout`                     |
| `kyoot/async`    | `fromPromise`, `tryPromise`, `never`, `toAsyncIterable`, `runPromise`, `runFiber`             |
| `kyoot/journal`  | `step`, `Diverged`                                                                            |
| `kyoot/sim`      | `run`, `explore`, `shrink`, `random`, `bounded`, `pct`, `replay`                              |

## Packages

- [`kyoot`](packages/kyoot) — core, built-in effects, `kyoot/async`, `kyoot/sim`, `kyoot/journal`
- [`@kyoot/ai`](packages/ai) — language models, tools, and providers as effects
- [`@kyoot/platform`](packages/platform) — file system and process effects with Node and in-memory handlers

## Development

Requires Node 22.18+.

```sh
pnpm install
node packages/kyoot/examples/sim/tickets.ts
pnpm check
```

MIT licensed. See [LICENSE](LICENSE).
