import { Kyoot } from "kyoot";
import type { BodyRow, BodyValue, Kyoot as K, MergeAll, Row } from "kyoot";
import type { ToolSchema } from "./model.ts";
import { jsonSchema, type Schema } from "./schema.ts";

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
): Tool<A, BodyValue<Out>, MergeAll<BodyRow<Out>>> => ({
  name,
  description,
  args,
  run: Kyoot.lift(run),
});

export const schemaOf = (t: Tool): ToolSchema => ({
  name: t.name,
  description: t.description,
  parameters: jsonSchema(t.args),
});
