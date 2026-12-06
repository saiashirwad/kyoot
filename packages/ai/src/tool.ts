import { Kyoot } from "kyoot";
import type { Kyoot as K, Row } from "kyoot";
import type { ToolSchema } from "./model.ts";
import { jsonSchema, type Schema } from "./schema.ts";

type ReturnValue<R> = R extends K<infer V, any> ? V : R;
type ReturnRow<R> = R extends K<any, infer S> ? S : {};

export interface Tool<A = any, R = unknown, S extends Row = any> {
  readonly name: string;
  readonly description: string;
  readonly args: Schema<A>;
  readonly run: (args: A) => K<R, S>;
}

export const Tool = <A, Out>(
  name: string,
  description: string,
  args: Schema<A>,
  run: (args: A) => Out,
): Tool<A, ReturnValue<Out>, ReturnRow<Out>> => ({
  name,
  description,
  args,
  run: (a) => {
    const r = run(a);
    return (Kyoot.isKyoot(r) ? r : Kyoot.succeed(r)) as K<ReturnValue<Out>, ReturnRow<Out>>;
  },
});

export const schemaOf = (t: Tool): ToolSchema => ({
  name: t.name,
  description: t.description,
  parameters: jsonSchema(t.args),
});
