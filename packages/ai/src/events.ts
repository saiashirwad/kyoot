import { effect } from "kyoot";
import type { ToolCall } from "./model.ts";

export type Event =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "call"; readonly call: ToolCall }
  | { readonly type: "result"; readonly call: ToolCall; readonly content: string };

const event = effect<Event, void>()("ai/event");

export const emit = event;
export const handle = event.handle;
export const intercept = event.intercept;
export const collect = event.collect;
export const discard = event.discard;

export const print = event.handle((e) => {
  process.stdout.write(
    e.type === "text"
      ? e.text
      : e.type === "call"
        ? `\n→ ${e.call.name}(${e.call.arguments})\n`
        : `← ${e.content}\n`,
  );
});
