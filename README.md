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

They both look, and then they both buy. The fix is to ask one question instead of two, such as `take: op<string, boolean>()`. With that, a thousand different schedules all pass.

Two programs that run at the same time are two fibers. They take turns, and a turn lasts until the next op. Who goes next depends on the seed, so the same seed always gives the same run. The default is to pick at random. `Sim.pct` does [probabilistic concurrency testing](https://doi.org/10.1145/1736020.1736040), which finds rare bugs a lot sooner. When a run fails, the simulator looks for a simpler one with the same problem, that switches between fibers as rarely as it can. That is why the trace above is so short.

Time is simulated as well, so a program that keeps retrying for three hours is done in a moment. If all fibers end up waiting for each other, you are told that it's a deadlock, and who waits for whom.

## Fibers

`Fiber.fork` starts a program next to the current one. It can use all the handlers around the fork, and `Fiber.join` waits for it and ends the same way it did, with a value, a failure or an exception. `Fiber.all`, `Fiber.race` and `Fiber.timeout` are built from those.

A fiber never outlives the one that forked it, or a `control` that was around the fork. Interrupting it runs its cleanup, and waits until that is done. If a handler ends a program from inside one of its fibers, then all of the program ends, the other fibers included.

There is one rule behind this: forking a program and joining it right away is the same as just running it. That holds for values, failures and exceptions, for handlers that end the program, and for cleanup that goes wrong. The tests check it with thousands of random programs.

## How it works

A program is an object with one function in it, its first step. The interpreter in [`machine.ts`](packages/kyoot/src/machine.ts) runs that, gets the next program back, and repeats. It keeps its own stack, with a frame for each generator, handler and cleanup that is in progress. So programs can be nested a hundred thousand levels deep without overflowing the stack of JavaScript.

An op looks down that stack for the nearest handler with its name. The code of the handler runs on top of the program that is waiting, but it only sees the handlers outside of its own. When it resumes, the rest of its code is dropped and the generator continues with the answer. When it doesn't, everything down to the handler is abandoned, and its cleanup runs on the way.

For those who know the field: handlers are deep and one-shot, and they can only resume as the last thing they do. A generator can't be copied, so there is no resuming twice, and no backtracking.

Every way to run a program uses this same interpreter. The simulator has one for each fiber, and also pauses it in front of the ops that do have a handler, because that is where another fiber can get in between. The interpreter itself knows nothing about time or promises, and it can't run two things at once. Those are ops too, and it is up to whoever runs the program to answer them.

In the types, a row is a union of `Op<Name, Payload, Answer, Failure>`, and a handler takes its own ops out of it. The name of an op is its identity, at runtime and in the types. Declaring `tickets/left` twice gives you the same op, and if the two don't have the same type, then using both in one program is a type error.

An op that a handler answers takes about a tenth of a microsecond, measured on an M5.

## What it can't do

It's an experiment, so a lot. If you want something to build on, use Effect.

- There is no runtime with a real clock and real I/O. Fibers, `Clock` and `Random` only work in the simulator, and everything else comes in through `Kyoot.step`.
- An interrupt can cut a `finally` short if the program got there by itself, because a generator doesn't tell anyone that it is in one. Cleanup in `Kyoot.ensuring` always gets to finish.
- TypeScript gives up on a single program with more than about a thousand different ops.
- The API changes whenever there is a better idea, and nobody looks back. It isn't on npm.

## Play with it

You need Node 22.18 or newer, and pnpm.

```sh
pnpm install
node packages/kyoot/examples/tickets.ts
```

That is the race for the last ticket again, with a payment in it, and with a fix. There is also [an order that survives between requests](packages/kyoot/examples/journal.ts), [a checkout that runs on events](packages/kyoot/examples/step.ts), and [a cache in front of a store](packages/kyoot/examples/layers.ts).

If you change something, `pnpm check` tells you whether it still works.

## Further reading

[Algebraic Effects for the Rest of Us](https://overreacted.io/algebraic-effects-for-the-rest-of-us/) explains the idea to people who write JavaScript. [Koka](https://koka-lang.github.io/koka/doc/index.html) is a language that is built around it. [Kyo](https://github.com/getkyo/kyo) does it for Scala, and kyoot started out as a small version of that for TypeScript.

[MIT licensed](LICENSE).
