# kyoot

An experiment with algebraic effects in TypeScript. It exists to try out ideas for effect systems, for fun. It is not a replacement for [Effect](https://effect.website).

```text
             tickets/left?
program  ───────────────────▶  whoever answers    an array, in a test
         ◀───────────────────                     a database
                   1                              a person, a week later
                                                  a scheduler that looks for race conditions
```

| Idea                                                       | What follows                                                                                |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| A program can only ask, even for failures, fibers and time | The same program runs in a test, step by step, from a journal and in a simulator            |
| Whoever answers holds the rest of the program              | They can answer later, write the answer down, let another program go first, or end it there |
| The type of a program lists everything it may ask          | A missing handler is a type error                                                           |
| Forking a program and joining it is the same as running it | Concurrency doesn't change what a program means                                             |

About 2,000 lines, no dependencies.

## A program

Ordinary code does what it says, right away. This function has a race condition: two buyers can both see that one ticket is left, and then both get it.

```ts
async function buy(fan: string) {
  const left = await db.countTickets();
  if (left === 0) return "sold out";
  await db.sellTo(fan);
  return "got a ticket";
}
```

In kyoot, it asks:

```ts
import { effect, Kyoot, op } from "kyoot";

const Tickets = effect("tickets", {
  left: op<void, number>(),
  sell: op<string>(),
});

const buy = (fan: string) =>
  Kyoot.gen(function* () {
    const left = yield* Tickets.left();
    if (left === 0) return "sold out";
    yield* Tickets.sell(fan);
    return "got a ticket";
  });
```

An op is like an exception that you can come back from:

```text
throw     stop  ──▶  nearest catch
yield*    stop  ──▶  nearest handler  ──▶  go on, with an answer
```

## Its type

`buy("ada")` is a value. Nothing happens until something runs it. TypeScript infers what it ends with, and its row, which is everything it may still ask:

```text
Kyoot<"got a ticket" | "sold out",  Op<"tickets/left", void, number> | Op<"tickets/sell", string, void>>
      ends with                        name            sends gets back
```

Handlers take ops out of the row. When it is empty, the program can run:

```text
                                            still open
buy("ada")                                  tickets/left   tickets/sell
  .pipe(Tickets.left.handle(() => 1))                      tickets/sell
  .pipe(boxOffice(1))                                                      can run
```

## Handlers

`handle` answers with a value, another program or a generator:

```ts
const boxOffice = (tickets: number, sold: string[] = []) =>
  Tickets.handle({
    left: () => tickets - sold.length,
    sell: (fan) => {
      sold.push(fan);
    },
  });

Kyoot.runSync(buy("ada").pipe(boxOffice(1))); // "got a ticket"
Kyoot.runSync(buy("ada").pipe(boxOffice(0))); // "sold out"
```

What a handler asks goes to the next handler out, even if it is the op that it is answering. So handlers are layers:

```text
buy  ── tickets/sell ──▶  announced  ── tickets/sell ──▶  boxOffice
```

```ts
const announced = Tickets.sell.handle(function* (fan) {
  console.log(`selling to ${fan}`);
  yield* Tickets.sell(fan);
});

Kyoot.runSync(buy("ada").pipe(announced, boxOffice(1))); // prints "selling to ada"
```

`control` also decides whether the program goes on:

```text
control(payload, resume)
  uses resume      the program goes on, with that answer
  doesn't          the program ends there, with what the handler returned
```

```ts
const closed = Tickets.left.control(() => "come back tomorrow");

Kyoot.runSync(buy("ada").pipe(closed, boxOffice(1))); // "come back tomorrow"
```

## Failures and cleanup

An op declares how it can fail. Its handler can't fail in any other way, and the failure stays in the row until something catches it:

```ts
import { Fail } from "kyoot";

type Declined = { readonly _tag: "Declined"; readonly reason: string };

const Cards = effect("cards", { charge: op<number, string, Declined>() });

const pay = Cards.charge(50).pipe(
  Fail.catchTag("Declined", ({ reason }) => `no ticket, ${reason}`),
);
```

Failures are expected and typed. Exceptions are bugs. They don't mix:

|                                    | `Fail.catchAll` | `catch` | `finally` |
| ---------------------------------- | :-------------: | :-----: | :-------: |
| `Fail.fail(error)`                 |        ✓        |         |     ✓     |
| `throw error`                      |                 |    ✓    |     ✓     |
| Ended by a `control`, or cancelled |                 |         |     ✓     |

Cleanup can ask questions too. It runs before anything recovers, and it has the last word, like in plain JavaScript:

```text
Fail.fail  ──▶  finally  ──▶  Fail.catchAll
```

## Running a program

Something has to answer what no handler does:

|                                         | Who answers what is left                       |
| --------------------------------------- | ---------------------------------------------- |
| `Kyoot.runSync`                         | Nobody. The row has to be empty                |
| `Kyoot.step`                            | You                                            |
| `Journal.step`                          | You, and every answer is written down          |
| `Sim.run`, `Sim.explore`, `Sim.exhaust` | The simulator, for fibers, time and randomness |

### Step by step

```text
step
├── done        value
└── not done    key, payload
                resume(answer) · fail(error) · raise(exception) · cancel()   ──▶  the next step
```

Checking `key` tells TypeScript what was sent, and what `resume` takes:

```ts
let step = Kyoot.step(buy("ada"));
while (!step.done) {
  if (step.key === "tickets/left") step = step.resume(await db.countTickets());
  else step = step.resume(await db.sellTo(step.payload));
}
console.log(step.value); // "got a ticket"
```

### From a journal

```text
             tickets/left            tickets/sell
first run    you answer 1            the process dies
second run   the journal answers 1   you answer
```

```ts
import * as Journal from "kyoot/journal";

const journal: Journal.Entry[] = JSON.parse(await load("ada"));
const step = Journal.step(buy("ada"), journal);
// Answer as many questions as you like, and then:
await save("ada", JSON.stringify(journal));
```

The journal is plain JSON:

```json
[{ "key": "tickets/left", "kind": "resume", "value": 1 }]
```

The code between the questions runs again, so it has to do the same every time. Ask for the time with an op, and don't call `Date.now()`. A program that asks something else than what was written down ends with `Journal.Diverged`.

### In the simulator

Ada and Bob both want the last ticket:

```ts
import { Fiber } from "kyoot";
import * as Sim from "kyoot/sim";

const lastTicket = Kyoot.defer(() => {
  const sold: string[] = [];
  const everyone = Fiber.all([buy("ada"), buy("bob")], { names: ["ada", "bob"] });
  return everyone.pipe(boxOffice(1, sold)).map(() => sold);
});

const race = Sim.explore(lastTicket, {
  seeds: 100,
  check: ({ exit }) => exit.ok && exit.value.length === 1,
});
if (!race.ok) console.log(Sim.format(race.result.trace));
```

It prints the simplest schedule that it can find in which they both get it:

```
main  fork ada
      fork bob
      wait for ada, bob
ada   tickets/left
bob   tickets/left
      tickets/sell "bob"
      done: ok "got a ticket"
ada   tickets/sell "ada"
      done: ok "got a ticket"
main  wait for ada
      done: ok ["bob","ada"]
```

```mermaid
sequenceDiagram
    participant ada
    participant office as box office
    participant bob
    ada->>office: tickets/left?
    office-->>ada: 1
    bob->>office: tickets/left?
    office-->>bob: 1
    bob->>office: tickets/sell
    ada->>office: tickets/sell
    Note over office: one ticket, sold twice
```

The fix is one question, `take: op<string, boolean>()`, instead of two. With that, a thousand different schedules pass:

```diff
 const buy = (fan: string) =>
   Kyoot.gen(function* () {
-    const left = yield* Tickets.left();
-    if (left === 0) return "sold out";
-    yield* Tickets.sell(fan);
-    return "got a ticket";
+    return (yield* Tickets.take(fan)) ? "got a ticket" : "sold out";
   });
```

How it searches:

```text
for each seed
  until the program is done
    if every fiber is asleep           move the clock to the first one that wakes up
    if they all wait for each other    stop, that is a deadlock
    pick a fiber                       at random, or with Sim.pct
    let it run until its next op
  if the check fails
    look for a run that fails too, but switches between fibers less often
    return the simplest one
```

The same seed always gives the same run. `Sim.pct` is [probabilistic concurrency testing](https://doi.org/10.1145/1736020.1736040), which finds rare races a lot sooner.

For a small program there is no need to sample. `Sim.exhaust` goes through every schedule there is:

```ts
const proof = Sim.exhaust(lastTicket, {
  check: ({ exit }) => exit.ok && exit.value.length === 1,
});
```

```text
explore     some schedules of any program         "found nothing"
exhaust     every schedule of a small program     "there is nothing", if it is complete
```

The core itself is checked in that way too, by another tool: see [models](models/README.md).

## Fibers

`Fiber.fork` starts a program next to the current one. `Fiber.join` waits for it, and ends the way it did. `Fiber.all`, `Fiber.race` and `Fiber.timeout` are built from those.

A fiber never outlives the one that forked it, or a `control` around the fork:

```text
main
├── a program with a control around it
│   ├── ada
│   │   └── timer
│   └── bob
└── carol
```

| What happens                           | What stops, after its cleanup |
| -------------------------------------- | ----------------------------- |
| `ada` is done                          | `timer`                       |
| The `control` ends the program for ada | `ada`, `timer` and `bob`      |
| `main` is done                         | Everything                    |

One rule holds for all programs. The tests check it with thousands of random ones, with failures, exceptions, handlers that end them and cleanup that goes wrong:

```text
fork a program and join it right away   =   just run it
```

## How it works

The interpreter has a stack of its own. This is what is on it when `buy` asks to sell a ticket:

```text
buy("ada").pipe(announced, boxOffice(1))

  the code of announced    running
  tickets/sell             waiting for an answer
  buy("ada")               paused at a yield*
  handler announced        answers tickets/sell                     ← nearest, so it was asked
  handler boxOffice        answers tickets/left and tickets/sell    ← gets what announced asks
```

An op goes down the stack to the nearest handler with its name. The code of a handler only sees what is below that handler.

```text
if the handler resumes
  drop what is left of its code, and continue buy with the answer
else
  drop everything down to the handler, run its cleanup, and go on with what the handler returned
```

|          |                                                                                                        |
| -------- | ------------------------------------------------------------------------------------------------------ |
| Handlers | Deep, and one-shot because a generator can't be copied. Resuming is the last thing that a handler does |
| Ops      | The name is the identity. Two declarations of `tickets/left` are the same op, and have to agree        |
| Depth    | A hundred thousand nested programs, because the stack isn't the one of JavaScript                      |
| Cost     | About 0.1 µs for an op that a handler answers, on an M5                                                |

```text
src
├── program.ts      # what a program is
├── effect.ts       # ops and handlers
├── row.ts          # the types that keep track of them
├── machine.ts      # the interpreter
├── fail.ts         # failures
├── fiber.ts        # fork, join, all, race and timeout
├── step.ts         # step by step
├── journal.ts      # from a journal
└── sim
    ├── scheduler.ts    # runs fibers on a simulated clock
    ├── strategy.ts     # picks who goes next
    ├── explore.ts      # finds a run that fails, and a simpler one
    └── exhaust.ts      # goes through every schedule
```

## Limits

|                                         | Why                                        | Instead                             |
| --------------------------------------- | ------------------------------------------ | ----------------------------------- |
| No real clock, no real I/O              | There is no runtime for them               | A loop, as in `examples/runtime.ts` |
| An interrupt can cut a `finally` short  | A generator doesn't tell when it is in one | `Kyoot.ensuring`                    |
| About 1,000 different ops in a program  | TypeScript gives up on more                | Handle some of them earlier         |
| The API keeps changing, it isn't on npm | It is an experiment                        | [Effect](https://effect.website)    |

## Examples

Requires Node 22.18 or newer, and pnpm.

```sh
pnpm install
node examples/tickets.ts
pnpm check   # format, lint, types and tests
```

```text
examples
├── agent.ts      # an AI agent that waits for a person, for as long as it takes
├── charge.ts     # a slow payment that is charged twice, and the fix
├── download.ts   # parts of a file at the same time, that clean up in every schedule
├── runtime.ts    # real timers and requests, in one loop
├── tickets.ts    # the race for the last ticket, with a payment, and the fix
├── journal.ts    # an order that survives between requests
├── step.ts       # a checkout that runs on events
└── layers.ts     # a cache in front of a store
```

## Background

- [Algebraic Effects for the Rest of Us](https://overreacted.io/algebraic-effects-for-the-rest-of-us/), for people who write JavaScript
- [Koka](https://koka-lang.github.io/koka/doc/index.html), a language built around the idea
- [Kyo](https://github.com/getkyo/kyo), which does it for Scala. kyoot started as a small version of it for TypeScript

[MIT licensed](LICENSE)
