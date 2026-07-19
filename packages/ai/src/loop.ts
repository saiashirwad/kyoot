import { Kyoot } from "kyoot";
import * as Fail from "kyoot/fail";
import type { BodyRow, Kyoot as K, MergeAll, Op, Row } from "kyoot";
import * as Events from "./events.ts";
import { Model, type Completion, type Message, type Request } from "./model.ts";
import * as Schema from "./schema.ts";
import { schemaOf, type Tool } from "./tool.ts";

export class TooManyRounds {
  readonly _tag = "TooManyRounds";
}

export interface ToolInvocation {
  readonly tool: string;
  readonly args: unknown;
}

export type ToolInterceptor<R = unknown> = (
  call: ToolInvocation,
  next: (args: unknown) => K<unknown, {}>,
) => R;

export interface Options<T extends Tool = never, R = unknown> {
  readonly tools?: readonly T[];
  readonly rounds?: number;
  readonly model?: string;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly aroundTool?: ToolInterceptor<R>;
}

export type Requires<T extends Tool, R = unknown> = MergeAll<
  | {
      "ai/model": Op<Request, Completion>;
      "ai/event": Op<Events.Event, void>;
      fail: Op<TooManyRounds, never>;
    }
  | (T extends Tool<any, any, infer S> ? Omit<S, "fail"> : never)
  | (BodyRow<R> extends infer S extends Row ? Omit<S, "fail"> : never)
>;

const show = (e: unknown) => (e instanceof Error ? e.message : JSON.stringify(e));

const parse = <A>(schema: Schema.Schema<A>, raw: string): { args: A } | { error: string } => {
  try {
    return { args: Schema.parse(schema, JSON.parse(raw)) };
  } catch (e) {
    return { error: show(e) };
  }
};

const run = (
  tool: Tool,
  args: unknown,
  around?: (call: ToolInvocation, next: (a: unknown) => K<unknown, {}>) => K<unknown, any>,
) => {
  const base = (a: unknown) => tool.run(a) as K<unknown, {}>;
  const ran = around ? around({ tool: tool.name, args }, base) : base(args);
  return ran
    .map((v) => JSON.stringify(v) ?? "null")
    .pipe(Fail.catchAll((e: unknown) => `error: ${show(e)}`));
};

export const loop = <A, T extends Tool = never, R = unknown>(
  messages: readonly Message[],
  { tools = [], rounds = 8, model, temperature, maxTokens, aroundTool }: Options<T, R>,
  schema?: Schema.Schema<A>,
): K<readonly [A, Message[]], Requires<T, R>> =>
  Kyoot.gen(function* () {
    const around = aroundTool && Kyoot.lift(aroundTool);
    if (schema && tools.some((tool) => tool.name === "answer"))
      throw new Error("Tool name answer is reserved for structured output");
    const schemas = tools.map(schemaOf);
    if (schema)
      schemas.push({
        name: "answer",
        description: "Give the final answer",
        parameters: Schema.jsonSchema(schema),
      });
    const added: Message[] = [];
    for (let round = 0; round < rounds; round++) {
      const { text, toolCalls } = yield* Model({
        messages: [...messages, ...added],
        ...(model !== undefined && { model }),
        ...(temperature !== undefined && { temperature }),
        ...(maxTokens !== undefined && { maxTokens }),
        tools: schemas.length > 0 ? schemas : undefined,
        toolChoice: schema ? "required" : "auto",
      });
      added.push({ role: "assistant", content: text, ...(toolCalls.length > 0 && { toolCalls }) });
      if (!schema && toolCalls.length === 0) return [text as A, added] as const;
      for (const call of toolCalls) {
        yield* Events.emit({ type: "call", call });
        const final = schema !== undefined && call.name === "answer";
        const tool = final ? undefined : tools.find((t) => t.name === call.name);
        const args = final ? schema : tool?.args;
        const r = args ? parse(args, call.arguments) : { error: `unknown tool ${call.name}` };
        const content = "error" in r ? r.error : tool ? yield* run(tool, r.args, around) : "ok";
        added.push({ role: "tool", toolCallId: call.id, content });
        yield* Events.emit({ type: "result", call, content });
        if (final && !("error" in r)) return [r.args as A, added] as const;
      }
    }
    return yield* Fail.fail(new TooManyRounds());
  }) as never;
