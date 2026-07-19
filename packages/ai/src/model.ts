import { effect, Kyoot } from "kyoot";
import type { Kyoot as K, Op, Row } from "kyoot";

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
}

export type Message =
  | { readonly role: "system" | "user"; readonly content: string }
  | {
      readonly role: "assistant";
      readonly content: string;
      readonly toolCalls?: readonly ToolCall[];
    }
  | { readonly role: "tool"; readonly content: string; readonly toolCallId: string };

export interface ToolSchema {
  readonly name: string;
  readonly description: string;
  readonly parameters: object;
}

export interface Request {
  readonly messages: readonly Message[];
  readonly model?: string;
  readonly tools?: readonly ToolSchema[];
  readonly toolChoice?: "auto" | "required";
  readonly temperature?: number;
  readonly maxTokens?: number;
}

export interface ModelConfig {
  readonly system?: string;
  readonly model?: string;
  readonly temperature?: number;
  readonly maxTokens?: number;
}

export interface Usage {
  readonly input: number;
  readonly output: number;
}

export interface Completion {
  readonly text: string;
  readonly toolCalls: readonly ToolCall[];
  readonly usage?: Usage;
}

const model = effect<Request, Completion>()("ai/model");

const withConfig = ({ system, ...patch }: ModelConfig) =>
  model.intercept((req, next) =>
    next({
      ...req,
      ...(patch.model !== undefined && { model: patch.model }),
      ...(patch.temperature !== undefined && { temperature: patch.temperature }),
      ...(patch.maxTokens !== undefined && { maxTokens: patch.maxTokens }),
      ...(system !== undefined && {
        messages: [{ role: "system", content: system }, ...req.messages],
      }),
    }),
  );

const usage = <A, S extends Row & { "ai/model"?: Op<Request, Completion> }>(k: K<A, S>) =>
  Kyoot.gen(function* () {
    const total = { input: 0, output: 0 };
    const a = yield* k.pipe(
      model.intercept((req, next) =>
        next(req).map((c) => {
          total.input += c.usage?.input ?? 0;
          total.output += c.usage?.output ?? 0;
          return c;
        }),
      ),
    );
    return [a, total] as const;
  });

export const Model = Object.assign(model, {
  with: withConfig,
  usage,
});
