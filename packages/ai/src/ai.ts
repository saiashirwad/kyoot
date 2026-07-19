import { Kyoot } from "kyoot";
import * as Var from "kyoot/var";
import { loop, type Options as Loop } from "./loop.ts";
import type { Message } from "./model.ts";
import type { Schema } from "./schema.ts";
import type { Tool } from "./tool.ts";

export interface Options<T extends Tool = never> extends Loop<T> {
  readonly system?: string;
  readonly messages?: readonly Message[];
}

const seed = (options?: Options<any>): readonly Message[] => [
  ...(options?.system ? [{ role: "system" as const, content: options.system }] : []),
  ...(options?.messages ?? []),
];

export const ask = <T extends Tool = never>(input: string, options: Options<T> = {}) =>
  loop<string, T>([...seed(options), { role: "user", content: input }], options).map(
    ([value]) => value,
  );

export const gen = <A, T extends Tool = never>(
  schema: Schema<A>,
  input: string,
  options: Options<T> = {},
) =>
  loop<A, T>([...seed(options), { role: "user", content: input }], options, schema).map(
    ([value]) => value,
  );

export const thread = <const Id extends string, T extends Tool = never>(
  id: Id,
  options: Options<T> = {},
) => {
  const history = Var.tag<readonly Message[]>()(`ai/thread/${id}` as const);
  const system: readonly Message[] = options.system
    ? [{ role: "system", content: options.system }]
    : [];

  const turn = <A>(input: string, schema?: Schema<A>) =>
    Kyoot.gen(function* () {
      const prev = yield* history.get();
      const user: Message = { role: "user", content: input };
      const [value, added] = yield* loop<A, T>([...system, ...prev, user], options, schema);
      yield* history.set([...prev, user, ...added]);
      return value;
    });

  return {
    messages: history.get,
    ask: (input: string) => turn<string>(input),
    gen: <A>(schema: Schema<A>, input: string) => turn<A>(input, schema),
    run: (initial: readonly Message[] = options.messages ?? []) => history.run(initial),
  };
};
