# kyoot

Typed algebraic effects for TypeScript.

A program's type lists the effects it still needs. Handlers are plain functions; each one answers an effect and removes it from the type. When nothing is left, the program can run: synchronously, on promises, one step at a time from a host, or on a seeded scheduler that searches for races.

- [Example](#example)
- [Effects and handlers](#effects-and-handlers)
- [Running a program](#running-a-program)
- [Driving a program from a host](#driving-a-program-from-a-host)
- [Built-in effects](#built-in-effects)
- [Concurrency](#concurrency)
- [Simulation](#simulation)
- [Packages](#packages)
- [Naming](#naming)
- [Development](#development)

## Example

```ts
import { effect, Kyoot } from "kyoot";

const Ask = effect<string, string>()("ask");

const program = Kyoot.gen(function* () {
  const name = yield* Ask("name?");
  return `hello ${name}`;
}); // Kyoot<string, { ask: Op<string, string> }>

const handled = program.pipe(Ask.handle(() => "ada"));
Kyoot.runSync(handled); // "hello ada"
```

## Effects and handlers

`effect<P, A>()(key)` declares an effect with payload `P` and answer `A`. Performing it adds `key` to the program's type.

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
  }); // needs "db/user", "fail" and "log"

const users = new Map([["1", { name: "ada" }]]);

greet("1").pipe(
  FindUser.handle((id) => users.get(id)),
  Log.print,
  Fail.run,
  Kyoot.runSync,
); // { ok: true, value: "hello ada" }
```

Running `greet` with any of those handlers missing is a type error. In tests, swap `Log.print` for `Log.collect` and the map for a fixture.

Each declared effect has:

| Method               | Use                                                                       |
| -------------------- | ------------------------------------------------------------------------- |
| `X.handle(f)`        | Answer the effect directly: return a value or a `Kyoot` program.          |
| `X.handleWith(make)` | Same, with state created fresh for each run.                              |
| `X.control(f)`       | Control-flow handler: gets `(payload, resume)` to abort or wrap the rest. |
| `X.intercept(f)`     | Observe, rewrite or deny the effect, then pass it on with `next`.         |

## Running a program

- `Kyoot.runSync(program)` runs a program with no effects left.
- `runPromise(program)` from `kyoot/async` runs one that also does async work.
- `Kyoot.step(program)` hands each effect to the caller. See below.

## Driving a program from a host

`Kyoot.step` pauses at each effect the program still needs. The host reads `key` and `payload` and answers with `resume`. The program does no IO itself, so the host decides how each request is answered: from a UI, a server, a queue, or a test script.

Here an order flow is plain code: a loop that collects items, a confirmation and a charge. The host answers from a UI.

```ts
const Ask = effect<string, string>()("ui/ask");
const Confirm = effect<string, boolean>()("ui/confirm");
const Charge = effect<{ cents: number }, string>()("payments/charge");

const order = Kyoot.gen(function* () {
  const items: string[] = [];
  while (true) {
    const item = yield* Ask("Add an item, or 'done'");
    if (item === "done") break;
    items.push(item);
  }
  if (items.length === 0) return "empty cart";

  const cents = items.length * 1_200;
  const ok = yield* Confirm(`Pay $${cents / 100} for ${items.join(", ")}?`);
  if (!ok) return "cancelled";

  const receipt = yield* Charge({ cents });
  return `paid, receipt ${receipt}`;
}); // Kyoot<string, { "ui/ask": ...; "ui/confirm": ...; "payments/charge": ... }>

let step = Kyoot.step(order);
while (!step.done) {
  switch (step.key) {
    case "ui/ask":
      step = step.resume(await prompt(step.payload));
      break;
    case "ui/confirm":
      step = step.resume(await confirm(step.payload));
      break;
    case "payments/charge":
      step = step.resume(await payments.charge(step.payload.cents));
      break;
  }
}
step.value; // "paid, receipt ch_123"
```

`step.key` is one of the effects in the program's type, and checking it narrows `payload` and what `resume` accepts. Each `step` is the flow paused at a point in the code, so this is a state machine without a state enum ([`step.ts`](packages/kyoot/examples/step.ts)).

A test drives the same loop with scripted answers. [`host.ts`](packages/ai/examples/host.ts) does this for an AI agent, answering `ai/model`, `ai/approve` and a tool call, and records every request.

- `cancel()` unwinds the program, running `finally` blocks and releasing resources. A step also cleans up when declared with `using`.
- Each step can be resumed once.
- A paused step lives in memory. To survive a restart, use a journal (below).

### Surviving a restart

`Journal.step` from `kyoot/journal` works like `Kyoot.step`, and appends each answer to a journal you can save. Passing a saved journal re-runs the program, answers it from the journal without doing any IO, and returns the step paused where it left off.

```ts
import * as Journal from "kyoot/journal";

const journal = await db.load(orderId); // [] for a new order
const step = Journal.step(order, journal);
if (!step.done && step.key === "ui/ask") {
  step.resume(await prompt(step.payload));
  await db.save(orderId, journal);
} // the next request loads the journal and carries on
```

- The program must ask the same things in the same order on every run. `Date.now()`, `Math.random()` and timers throw while it runs.
- Handlers inside the program run again on replay, so leave anything with real side effects for the host to answer.
- If the code changed and the program asks for something else, `Journal.step` throws `Diverged`.
- Dropping a journaled step doesn't run its cleanup; `cancel()` does.

[`journal.ts`](packages/kyoot/examples/journal.ts) runs the order flow across requests, keeping only the journal between them.

## Built-in effects

| Import           | Provides                                                      | Handlers                                      |
| ---------------- | ------------------------------------------------------------- | --------------------------------------------- |
| `kyoot/fail`     | `fail`, `catchAll`, `catchTag`, `mapError`                    | `run`, `orThrow`                              |
| `kyoot/emit`     | `value`, a stream of values out of a program                  | `collect`, `forEach`, `discard`               |
| `kyoot/env`      | `tag`, typed dependencies                                     | `provide`                                     |
| `kyoot/var`      | `tag`, local state with `get`, `set`, `update`                | `run(initial)`                                |
| `kyoot/log`      | `debug`, `info`, `warn`, `error`                              | `print`, `collect`, `discard`                 |
| `kyoot/random`   | `next`, `int`                                                 | `live`, `seeded(seed)`                        |
| `kyoot/resource` | `acquire(open, close)`, released in reverse order on any exit | `run`                                         |
| `kyoot/async`    | `Async`, `Clock`, `Retry`                                     | `runPromise`, `Clock.virtual`, `Clock.manual` |
| `kyoot/sim`      | The `Async` effects, on a seeded scheduler                    | `Sim.run`, `Sim.explore`                      |

## Concurrency

`Async.fork`, `join`, `all`, `race`, `timeout` and `sleep` are effects. `runPromise` answers them with real fibers and timers.

```ts
const both = Async.all([buyTicket("alice"), buyTicket("bob")]);
await runPromise(both.pipe(Async.provide(liveDb)));
```

Handlers don't cross a fork. `Async.provide(handler)` installs one in every fiber.

## Simulation

`kyoot/sim` runs the same program on a seeded scheduler with virtual time. Your own effects are answered by a fake `world`, and `check` is an invariant over the result.

```ts
const found = Sim.explore(both, { seeds: 1000, world, check: noOversell });
```

`explore` runs schedules until one breaks the invariant, then shrinks it. For [`examples/sim/tickets.ts`](packages/kyoot/examples/sim/tickets.ts), where two fans buy the last ticket:

```text
main   fork alice
       fork bob
       join alice
alice  db/get "tickets" → 1
bob    db/get "tickets" → 1
       payments/charge {"fan":"bob","cents":9900}
       db/set {"key":"tickets","value":0}
       done: ok
alice  payments/charge {"fan":"alice","cents":9900}
       db/set {"key":"tickets","value":0}
       done: ok
main   join bob
       done: ok ["alice: got a ticket","bob: got a ticket"]
```

`Sim.run(program, { strategy: Sim.replay(choices) })` replays a schedule exactly.

- The clock moves only when every fiber is waiting, so hours of timeouts and backoff run in milliseconds.
- During a run, `Date.now`, `performance.now`, `Math.random`, timers, `fetch` and `crypto` randomness throw. Pass `{ guard: false }` to allow them. Module-level code is not covered.
- A world responder can return `Sim.fail(error)` to fail with the program's typed error.

## Packages

| Package                                | Contents                                                          |
| -------------------------------------- | ----------------------------------------------------------------- |
| [`kyoot`](packages/kyoot)              | Core, built-in effects, `kyoot/async`, `kyoot/sim`                |
| [`@kyoot/ai`](packages/ai)             | Models, tools and providers as effects                            |
| [`@kyoot/platform`](packages/platform) | File system and process effects, with Node and in-memory handlers |

## Naming

- `X.run` is an effect's default handler (`Fail.run`, `Var.run`, `Resource.run`).
- Other handlers are named by behaviour, the same way across effects: `live`, `virtual`, `manual`, `seeded`, `print`, `forEach(f)`, `collect`, `discard`. `provide` supplies a service.
- Functions that aren't handlers aren't named like them (`Retry.retry`).
- Each operation has its own key. `Var` has `var/<id>/get`, `var/<id>/set` and `var/<id>/update`, so you can intercept only sets.

## Development

Requires Node 22.18+, which runs TypeScript directly.

```sh
pnpm install
node packages/kyoot/examples/sim/tickets.ts
pnpm check   # format, lint, typecheck, test
```

Examples live in [`packages/kyoot/examples`](packages/kyoot/examples), [`packages/ai/examples`](packages/ai/examples) and [`packages/platform/examples`](packages/platform/examples).

MIT licensed. See [LICENSE](LICENSE).
