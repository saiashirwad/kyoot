# kyoot

Write down what a program does. Decide later what that means.

Usually the two go together. A line like `await db.sellTo(fan)` says what the program wants, and also goes and does it, right there. That is fine until you want to run the same code in another way: in a test without a database, one step at a time while somebody makes up their mind, tomorrow from where it stopped today, or a hundred times in a slightly different order to see if it breaks.

In kyoot, a program can only ask. Something outside of it comes up with the answers. This is a research project to find out how far that one idea goes in TypeScript.

## A program asks

This one buys a ticket:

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

Every `yield*` is a question. `left` takes nothing and wants a number back. `sell` takes a name and only wants to know when it's done. The program has no idea who is going to answer, and `buy("ada")` doesn't buy anything yet. It just gives you the program, as a value.

TypeScript does know what the program is going to ask. It's in the type, and you can't run a program until there is an answer for everything.

## A handler answers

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

This box office keeps its tickets in memory, which is all that a test needs.

Handlers can also sit in between. This one tells you what is going on, and passes the question on to the next handler:

```ts
const announced = Tickets.sell.handle(function* (fan) {
  console.log(`selling to ${fan}`);
  yield* Tickets.sell(fan);
});

Kyoot.runSync(buy("ada").pipe(announced, boxOffice(1))); // prints "selling to ada"
```

And this one doesn't answer at all, so the program ends there:

```ts
const closed = Tickets.left.control(() => "come back tomorrow");

Kyoot.runSync(buy("ada").pipe(closed, boxOffice(1))); // "come back tomorrow"
```

## One program, many ways to run it

With the asking and the answering apart, there is room for something in the middle. `buy` stays the same in all of these.

### One question at a time

`Kyoot.step` runs up to the first question and stops. You answer when you're ready. That is how you connect a program to a real database, a web page or a person.

```ts
let step = Kyoot.step(buy("ada"));
while (!step.done) {
  if (step.key === "tickets/left") step = step.resume(await db.countTickets());
  else step = step.resume(await db.sellTo(step.payload));
}
console.log(step.value); // "got a ticket"
```

### From where it stopped

`Journal.step` does the same, and also writes down each answer. What it writes is plain JSON. Hand that to the same program next week, or on another machine, and it goes straight to the first question that has no answer yet.

```ts
import * as Journal from "kyoot/journal";

const journal = JSON.parse(await load("ada"));
const step = Journal.step(buy("ada"), journal);
// Answer as many questions as you like, and then:
await save("ada", JSON.stringify(journal));
```

### All at once

Ada and Bob both want the last ticket. What could go wrong? The simulator runs them side by side, in a different order each time, until something does.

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

They both look, and then they both buy. This is the simplest way to make it happen that the simulator could find, and it happens the same way every time, so you can take your time to fix it. Time is simulated as well. A program that waits for an hour is done right away.

## When something goes wrong

A question can say how it might fail. Then its handler can't fail in any other way, and the failure stays in the type of the program until someone deals with it.

```ts
import { Fail } from "kyoot";

type Declined = { readonly _tag: "Declined"; readonly reason: string };

const Cards = effect("cards", { charge: op<number, string, Declined>() });

const pay = Cards.charge(50).pipe(
  Fail.catchTag("Declined", ({ reason }) => `no ticket, ${reason}`),
);
```

Cleanup goes in a `finally`, like you're used to. It runs however the program ends, even if somebody stops it halfway.

## What it can't do

kyoot never waits for anything itself. This version has no runtime for real time and real I/O, so running things side by side, the clock and randomness only work in the simulator. The outside world comes in through `Kyoot.step`.

You also shouldn't build on it. The API changes every time there is a better idea, and nobody looks back. It isn't on npm either.

## Try it

You need Node 22.18 or newer, and pnpm.

```sh
pnpm install
node packages/kyoot/examples/tickets.ts
```

That is the race for the last ticket again, this time with a payment in it, and with a fix. There is also [an order that survives between requests](packages/kyoot/examples/journal.ts), [a checkout that runs on events](packages/kyoot/examples/step.ts), and [a cache in front of a store](packages/kyoot/examples/layers.ts).

If you change something, `pnpm check` tells you whether it still works.

## Where the idea comes from

It's called algebraic effects, and there are languages built around it, like [Koka](https://koka-lang.github.io/koka/doc/index.html). [Kyo](https://github.com/getkyo/kyo) does it for Scala. kyoot started out as a small version of that for TypeScript.

[MIT licensed](LICENSE).
