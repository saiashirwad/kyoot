# kyoot

Typed algebraic effects for TypeScript, as a research prototype. A program describes what it wants done. Handlers decide what that means, and a driver decides how it runs: straight through, one step at a time, from a journal, or on a simulated scheduler that looks for races.

Performing an effect adds it to the program's type, and handling it takes it out again. A program only runs once nothing is left, so a missing handler is a type error.

## Quick start

```ts
import { effect, Fail, Kyoot, op } from "kyoot";

const Users = effect("users", {
  find: op<string, { name: string } | undefined>(),
});

const greet = (id: string) =>
  Kyoot.gen(function* () {
    const user = yield* Users.find(id);
    if (!user) return yield* Fail.fail(`no user ${id}`);
    return `hello ${user.name}`;
  });

const users = new Map([["1", { name: "ada" }]]);

greet("1").pipe(Users.handle({ find: (id) => users.get(id) }), Fail.run, Kyoot.runSync); // { ok: true, value: "hello ada" }
```

## Effects

An effect is a named group of ops. `op<string, number>()` takes a string and answers with a number.

```ts
const Db = effect("db", {
  get: op<string, number>(),
  set: op<{ key: string; value: number }>(),
});
```

`handle` answers ops with a value, a program, or a generator. It works on the whole effect or on a single op, and the ops you leave out stay in the program's type.

```ts
program.pipe(
  Db.get.handle((key) => cache.get(key) ?? Db.get(key)),
  Db.handle({
    get: (key) => db.get(key) ?? 0,
    set: ({ key, value }) => {
      db.set(key, value);
    },
  }),
);
```

An op performed inside its own handler goes to the next handler out. That is how the cache above falls back on the database, and how handlers stack ([`layers.ts`](packages/kyoot/examples/layers.ts)).

`control` also decides whether the program goes on: it gets `(payload, resume)`, and whatever it returns without resuming becomes the program's result.

Handlers reach into the fibers that are forked inside them. A fiber can end the program like any other part of it can, and then all of it ends, the other fibers included. Forking a program and joining it right away is the same as just running it. A fiber also can't outlive a `control` that it was forked in.

An op's name, such as `db/get`, is its identity. It is what shows up in traces, journals and errors. Declaring the same name with a different type is a type error.

## Failures

An op says how it can fail, as in `op<string, User, NotFound>()`, and its handlers can't fail in any other way. Whoever performs it can recover, and in a `.pipe` the type of the error is inferred:

```ts
Users.load(id).pipe(Fail.catchTag("NotFound", (error) => guest(error.id)));
```

Cleanup in a `finally` or in `Kyoot.ensuring` runs before the recovery does. An interrupt that arrives while `ensuring` is cleaning up waits for it. A `finally` that was reached normally gives no such guarantee, because a generator doesn't tell when it is inside one.

## Drivers

- **`Kyoot.runSync`** runs a program whose effects are all handled.
- **`Kyoot.step`** stops at each op that is left, for a UI, a server or a test to answer. Checking `step.key` tells which op it is, and what it takes ([`step.ts`](packages/kyoot/examples/step.ts)).
- **`Journal.step`**, from `kyoot/journal`, does the same and records the answers. Given a journal, it replays that first, so a program picks up where it was after a restart ([`journal.ts`](packages/kyoot/examples/journal.ts)). It throws `Journal.Diverged` if the program no longer does what was recorded.
- **`Sim.run`** and **`Sim.explore`**, from `kyoot/sim`, run fibers on virtual time. The same seed gives the same run, and `explore` tries many, then shrinks a schedule that fails ([`tickets.ts`](packages/kyoot/examples/tickets.ts)).

`Fiber`, `Clock` and `Random` are effects too. The simulator answers them. There is no live scheduler on this branch, so fibers only run there.

## Development

Requires Node 22.18+.

```sh
pnpm install
node packages/kyoot/examples/tickets.ts
pnpm check
pnpm bench:types # how long TypeScript takes to check programs built on kyoot
```

MIT licensed. See [LICENSE](LICENSE).
