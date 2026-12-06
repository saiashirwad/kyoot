import type { Kyoot as K, Row } from "kyoot";
import type { ToolSchema } from "./model.ts";
import { jsonSchema, type Schema } from "./schema.ts";

export interface Tool<A = any, R = unknown, S extends Row = any> {
  readonly name: string;
  readonly description: string;
  readonly args: Schema<A>;
  readonly run: (args: A) => K<R, S>;
}

export const Tool = <A, R, S extends Row>(
  name: string,
  description: string,
  args: Schema<A>,
  run: (args: A) => K<R, S>,
): Tool<A, R, S> => ({ name, description, args, run });

export const schemaOf = (t: Tool): ToolSchema => ({
  name: t.name,
  description: t.description,
  parameters: jsonSchema(t.args),
});
