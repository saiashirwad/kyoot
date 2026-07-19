import { Kyoot } from "../src/index.ts";
import * as Fail from "../src/effects/fail.ts";
import * as Async from "../src/async/index.ts";
import * as Fiber from "../src/async/fiber.ts";

class NotFound {
  readonly _tag = "NotFound";
  readonly name: string;
  constructor(name: string) {
    this.name = name;
  }
}

type Pokemon = { name: string; types: { type: { name: string } }[] };

const pokemon = (name: string) =>
  Kyoot.gen(function* () {
    const url = `https://pokeapi.co/api/v2/pokemon/${name}`;
    const res = yield* Async.fromPromise((signal) => fetch(url, { signal }));
    if (!res.ok) yield* Fail.fail(new NotFound(name));
    const data = yield* Async.fromPromise<Pokemon>(() => res.json());
    return `${data.name}: ${data.types.map((t) => t.type.name).join("/")}`;
  });

const main = Kyoot.gen(function* () {
  const winner = yield* Fiber.race(pokemon("pikachu"), pokemon("slowpoke"));
  const starters = yield* Fiber.all(["bulbasaur", "charmander", "squirtle"].map(pokemon));
  const ditto = yield* Fiber.timeout(5000, pokemon("ditto")).pipe(Fail.run);
  return { winner, starters, ditto };
}).pipe(Fail.run);

console.log(await Async.runPromise(main));
