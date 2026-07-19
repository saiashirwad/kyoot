import { effect, Kyoot } from "../src/index.ts";
import * as Emit from "../src/effects/emit.ts";
import * as Fail from "../src/effects/fail.ts";
import * as Log from "../src/effects/log.ts";
import * as Async from "../src/async/index.ts";
import * as Clock from "../src/async/clock.ts";
import * as Fiber from "../src/async/fiber.ts";

interface Prompt {
  readonly messages: readonly string[];
}

const Model = effect<Prompt, string>()("model");
const Search = effect<{ query: string }, string[]>()("search");

class RateLimited {
  readonly _tag = "RateLimited";
}

const agent = (question: string) =>
  Kyoot.gen(function* () {
    yield* Log.info(`question: ${question}`);
    const query = yield* Model({ messages: [`search query for: ${question}`] });
    const results = yield* Search({ query });
    yield* Log.info(`found ${results.length} results`);
    return yield* Model({ messages: [question, ...results] });
  });

const flakyModel = (failures: number) =>
  Kyoot.perRun(() => {
    let calls = 0;
    const complete = ({ messages }: Prompt) =>
      Kyoot.gen(function* () {
        if (calls++ < failures) {
          yield* Log.warn("rate limited");
          return yield* Fail.fail(new RateLimited());
        }
        const reply = `reply to "${messages.at(-1)}"`;
        for (const token of reply.split(" ")) {
          yield* Clock.sleep(20);
          yield* Emit.value(token);
        }
        return reply;
      });

    return Model.handle((prompt) =>
      complete(prompt).pipe(Fail.retry({ times: 3, delay: (n) => 50 * 2 ** n })),
    );
  });

const localSearch = Search.handle(({ query }) => [`${query} → doc 1`, `${query} → doc 2`]);

const program = agent("why is the sky blue?").pipe(
  flakyModel(1),
  localSearch,
  Emit.forEach((token: string) => process.stdout.write(`${token} `)),
  Log.print,
  Fail.run,
);

const answer = await Fiber.timeout(5_000, program).pipe(Fail.orThrow, Async.runPromise);
console.log("\n", answer);
