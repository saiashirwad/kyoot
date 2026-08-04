# kyoot

An experiment with algebraic effects in TypeScript.

This is a research project, and mostly a fun one. I'm a happy user of [Effect](https://effect.website), and kyoot isn't meant to replace it. It's a place to mess around with new ideas for effect systems, and to see where they go. All of it is about 1,900 lines without dependencies, so you can read the whole thing.

These are the ideas so far:

- A program can only ask for things. Failures, fibers and even the time are questions that someone else answers.
- The types list every single thing that a program may ask for.
- One small interpreter is enough to run a program, to step through it, to pick it up again a week later, and to search it for race conditions.
- Forking a program and joining it right away is exactly the same as running it.

The rest of this page shows what that looks like. You don't need to know what an algebraic effect is.

## A program that only asks

This is how you would normally sell a ticket:

```ts
async function buy(fan: string) {
  const left = await db.countTickets();
  if (left === 0) return "sold out";
  await db.sellTo(fan);
  return "got a ticket";
}
```

It has a race condition. If two people buy at the same moment, they can both see that there is one ticket left, and then they both get it. To see that happen you would need a fake database and a lot of luck with the timing. We'll come back to it.

This is the same function in kyoot:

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

It reads almost the same, but the database is gone. `Tickets.left()` doesn't look anything up. It asks, and `yield*` waits for the answer. Who answers is decided somewhere else.

If you know exceptions, you know half of how that works. `throw` stops a function, and whoever has a `try` around it decides what happens next. An effect does that too, except that the function can go on afterwards, with an answer.

So everything a program wants from the outside world goes through one door, and you can put anything behind it. It can be an array in a test, or a real database. It can be a person who takes a week to reply. Or it can be a scheduler that runs `buy` twice at the same time, in a different order on every try, until two people get the same ticket. All of these are below, and `buy` stays the same in each of them.

## Programs and their types

`effect` declares a group of operations, or ops for short. `op<void, number>()` sends nothing and gets a number back. `op<string>()` sends a string and only has to be done.

Calling `buy("ada")` doesn't buy anything. It returns a program, which is a plain value, and TypeScript knows what is in it:

```ts
buy("ada");
// Kyoot<"got a ticket" | "sold out",
//   Op<"tickets/left", void, number> | Op<"tickets/sell", string, void>>
```

First comes what it ends with. Then comes its row: the union of every op that it may still perform. When one program uses another, their rows are combined. All of this is inferred, so you rarely have to write it down.

## Handlers

A handler goes around a program and answers some of its ops:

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

What it answers disappears from the row, and `runSync` only takes a program with an empty one. Anything else doesn't compile, and the error names what is missing:

```ts
Kyoot.runSync(buy("ada").pipe(Tickets.left.handle(() => 1)));
// Type error, "unhandled effects": "tickets/sell"
```

An answer can be a value, another program or a generator. That means a handler can perform ops too, and those go to the handlers further out. Even the op that it is answering does:

```ts
const announced = Tickets.sell.handle(function* (fan) {
  console.log(`selling to ${fan}`);
  yield* Tickets.sell(fan);
});

Kyoot.runSync(buy("ada").pipe(announced, boxOffice(1))); // prints "selling to ada"
```

So handlers stack, like layers. A cache, a log or a permission check is just a handler between a program and the real thing.

With `control`, a handler also decides whether the program goes on at all. It gets a `resume` function. If it doesn't use that, the program ends there, with whatever the handler returned:

```ts
const closed = Tickets.left.control(() => "come back tomorrow");

Kyoot.runSync(buy("ada").pipe(closed, boxOffice(1))); // "come back tomorrow"
```

## Failures and cleanup

An op can say how it may fail:

```ts
import { Fail } from "kyoot";

type Declined = { readonly _tag: "Declined"; readonly reason: string };

const Cards = effect("cards", { charge: op<number, string, Declined>() });

const pay = Cards.charge(50).pipe(
  Fail.catchTag("Declined", ({ reason }) => `no ticket, ${reason}`),
);
```

Its handler can't fail in any other way, and the failure stays in the row until someone catches it. Failures and exceptions are kept apart. A failure is something you expected, so it has a type, and `catch` doesn't see it. An exception is a bug, so it has none, and `Fail.catchAll` doesn't see it. `Fail.run` turns both of them into a value.

`finally` works for either. It can perform ops, and it runs however the program ends, also when a handler stops it or when you cancel it halfway. It runs before anyone recovers, and as always in JavaScript, it has the last word.

## Running a program

`runSync` needs an answer for everything. The other ways to run a program leave some ops open, for someone else to answer.

### One question at a time

`Kyoot.step` runs up to the first open op and stops there. The answer can take as long as it needs, so this is how you connect a program to a database, a web page or a person:

```ts
let step = Kyoot.step(buy("ada"));
while (!step.done) {
  if (step.key === "tickets/left") step = step.resume(await db.countTickets());
  else step = step.resume(await db.sellTo(step.payload));
}
console.log(step.value); // "got a ticket"
```

A step is a union with a case for each op in the row. Once you have checked its `key`, TypeScript knows what was sent and what `resume` takes. You can also `fail` the op in a way that it declares, `raise` an exception at it, or `cancel` the program.

### From a journal

`Journal.step` does the same, and writes down every answer that you give:

```ts
import * as Journal from "kyoot/journal";

const journal: Journal.Entry[] = JSON.parse(await load("ada"));
const step = Journal.step(buy("ada"), journal);
// Answer as many questions as you like, and then:
await save("ada", JSON.stringify(journal));
```

After the first answer, this is what you saved:

```json
[{ "key": "tickets/left", "kind": "resume", "value": 1 }]
```

Start the same program with that a week later, on another machine, and it stops at the first question that has no answer yet. What happens between the questions runs again, so that has to be the same every time. A program that needs the time should ask for it with an op, and not call `Date.now()`. If it asks for something else than what was written down, then you get an error, `Journal.Diverged`, instead of the wrong answers.

### In the simulator

Back to that race condition. Ada and Bob both want the last ticket:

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

In a picture:

```mermaid
sequenceDiagram
    participant ada
    participant office as box office
    participant bob
    ada->>office: how many are left?
    office-->>ada: 1
    bob->>office: how many are left?
    office-->>bob: 1
    bob->>office: sell me one
    ada->>office: sell me one
    Note over office: one ticket, sold twice
```

The fix is to ask one question, `take: op<string, boolean>()`, instead of two. With that, a thousand different schedules all pass:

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

This is how it finds them:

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

The same seed always picks the same fibers, so you can repeat a run as often as you like. `Sim.pct` is [probabilistic concurrency testing](https://doi.org/10.1145/1736020.1736040), which finds rare races a lot sooner. And because the clock jumps, a program that keeps retrying for three hours is done in a moment.

## Fibers

`Fiber.fork` starts a program next to the current one. `Fiber.join` waits for it, and ends the same way it did. A fiber never outlives the one that forked it, or a `control` around the fork:

```text
main
├── a program with a control around it
│   ├── ada
│   │   └── timer      # stops when ada is done
│   └── bob
└── carol
```

Say that `ada` asks for something, and the `control` decides that the program ends there. Then `ada`, her timer and `bob` all stop and clean up. `carol` is outside of it, so she goes on.

There is one rule behind this:

```text
fork a program and join it right away   =   just run it
```

That holds for values, failures and exceptions, for handlers that end the program, and for cleanup that goes wrong. The tests check it with thousands of random programs.

## How it works

The interpreter has a stack of its own. This is what is on it when `buy` wants to sell a ticket:

```text
buy("ada").pipe(announced, boxOffice(1))

  the code of announced    running
  tickets/sell             waiting for an answer
  buy("ada")               paused at a yield*
  handler announced        answers tickets/sell                     ← nearest, so it was asked
  handler boxOffice        answers tickets/left and tickets/sell    ← gets what announced asks
```

A question goes down the stack to the nearest handler that knows its name. The code of that handler only sees what is below it, which is why `announced` can ask to sell a ticket too. Then there are two ways to go on:

```text
if the handler resumes
  drop what is left of its code, and continue buy with the answer
else
  drop everything down to the handler, run its cleanup, and go on with what the handler returned
```

Because the stack isn't the one of JavaScript, programs can be nested a hundred thousand levels deep. An op that a handler answers takes about a tenth of a microsecond on an M5.

For those who know the field: handlers are deep and one-shot, and they can only resume as the last thing they do. A generator can't be copied, so there is no backtracking. The name of an op is its identity, so declaring `tickets/left` twice gives you the same op, and TypeScript complains if the two don't agree.

Every way to run a program uses this same interpreter. The only difference is who answers what is left when it gets to the bottom:

```text
runSync         nobody, so there can't be anything left
Kyoot.step      you
Journal.step    you, and it is written down
Sim.run         the simulator, which has one interpreter for each fiber
```

That's all there is to it. If you want to read the code, this is where things are:

```text
packages/kyoot/src
├── program.ts      # what a program is
├── effect.ts       # ops and handlers
├── row.ts          # the types that keep track of them
├── machine.ts      # the interpreter
├── fail.ts         # failures
├── fiber.ts        # fork, join, all, race and timeout
├── step.ts         # one question at a time
├── journal.ts      # and written down
└── sim
    ├── scheduler.ts    # runs fibers on a simulated clock
    ├── strategy.ts     # picks who goes next
    └── explore.ts      # finds a run that fails, and a simpler one
```

## What it can't do

It's an experiment, so a lot. If you want something to build on, use Effect.

|                                               | Why                                        | What to do                             |
| --------------------------------------------- | ------------------------------------------ | -------------------------------------- |
| Run by itself, with a real clock and real I/O | There is no runtime for that               | Answer the questions with `Kyoot.step` |
| Protect a `finally` from an interrupt         | A generator doesn't tell when it is in one | Use `Kyoot.ensuring`                   |
| Have more than about 1,000 ops in one program | TypeScript gives up                        | Handle some of them earlier            |
| Stay the same                                 | There is always a better idea              | Don't get attached                     |

It isn't on npm either.

## Play with it

You need Node 22.18 or newer, and pnpm.

```sh
pnpm install
node packages/kyoot/examples/tickets.ts
```

There are four [examples](packages/kyoot/examples):

```text
tickets.ts    # this race again, with a payment in it, and with a fix
journal.ts    # an order that survives between requests
step.ts       # a checkout that runs on events
layers.ts     # a cache in front of a store
```

If you change something, `pnpm check` tells you whether it still works.

## Further reading

[Algebraic Effects for the Rest of Us](https://overreacted.io/algebraic-effects-for-the-rest-of-us/) explains the idea to people who write JavaScript. [Koka](https://koka-lang.github.io/koka/doc/index.html) is a language that is built around it. [Kyo](https://github.com/getkyo/kyo) does it for Scala, and kyoot started out as a small version of that for TypeScript.

[MIT licensed](LICENSE).
