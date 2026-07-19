import { effect, Kyoot } from "kyoot";
import type { Kyoot as K, Op, Row } from "kyoot";
import type { ToolCall } from "./model.ts";

export type Event =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "call"; readonly call: ToolCall }
  | { readonly type: "result"; readonly call: ToolCall; readonly content: string };

const event = effect<Event, void>()("ai/event");

export const emit = event;
export const handle = event.handle;
export const handleWith = event.handleWith;
export const intercept = event.intercept;

export const forEach = (f: (e: Event) => void) => event.handle(f);

export const collect = <A, S extends Row & { "ai/event"?: Op<Event, void> }>(k: K<A, S>) =>
  Kyoot.gen(function* () {
    const items: Event[] = [];
    const value = yield* k.pipe(
      event.handle((e) => {
        items.push(e);
      }),
    );
    return [value, items] as const;
  });

export const print = event.handle((e) => {
  process.stdout.write(
    e.type === "text"
      ? e.text
      : e.type === "call"
        ? `\n→ ${e.call.name}(${e.call.arguments})\n`
        : `← ${e.content}\n`,
  );
});

export const discard = event.handle(() => {});
