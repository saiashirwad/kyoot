import { effect, Fail, Kyoot, op } from "kyoot";
import * as Journal from "kyoot/journal";

type Call = { readonly tool: string; readonly input: string };
type Reply = { readonly say: string } | { readonly call: Call };
type Message = { readonly from: "user" | "model" | "tool"; readonly text: string };
type ToolError = { readonly _tag: "ToolError"; readonly reason: string };

const Model = effect("model", { reply: op<readonly Message[], Reply>() });
const Tools = effect("tools", { run: op<Call, string, ToolError>() });
const Person = effect("person", { approve: op<Call, boolean>() });

const needsApproval = (call: Call) => call.tool === "refund";

const use = (call: Call) =>
  Kyoot.gen(function* () {
    if (needsApproval(call) && !(yield* Person.approve(call))) return "a person said no";
    return yield* Tools.run(call);
  }).pipe(Fail.catchTag("ToolError", ({ reason }) => `error: ${reason}`));

export const agent = (task: string) =>
  Kyoot.gen(function* () {
    const history: Message[] = [{ from: "user", text: task }];
    for (let turn = 0; turn < 10; turn++) {
      const reply = yield* Model.reply(history);
      if ("say" in reply) return reply.say;
      const { tool, input } = reply.call;
      history.push({ from: "model", text: `${tool}(${input})` });
      history.push({ from: "tool", text: yield* use(reply.call) });
    }
    return "gave up";
  });

export interface Services {
  readonly model: (history: readonly Message[]) => Promise<Reply>;
  readonly tools: Readonly<Record<string, (input: string) => Promise<string>>>;
}

export type Status = { readonly waitingFor: Call } | { readonly said: string };

export type Store = Map<string, string>;

/**
 * Goes on with a task until it is done, or needs a person. `approved` is what that person said. If the
 * process dies after a tool has run, but before that is stored, then the tool runs again. So a real
 * refund also needs a key, like the payment in `charge.ts`.
 */
export async function wake(
  store: Store,
  { model, tools }: Services,
  task: string,
  approved?: boolean,
): Promise<Status> {
  const journal: Journal.Entry[] = JSON.parse(store.get(task) ?? "[]");
  let step = Journal.step(agent(task), journal);
  while (!step.done) {
    if (step.key === "person/approve") {
      if (approved === undefined) return { waitingFor: step.payload };
      step = step.resume(approved);
      approved = undefined;
    } else if (step.key === "model/reply") {
      step = step.resume(await model(step.payload));
    } else {
      const { tool, input } = step.payload;
      const run = tools[tool];
      if (run === undefined) step = step.fail({ _tag: "ToolError", reason: `no tool '${tool}'` });
      else step = step.resume(await run(input));
    }
    store.set(task, JSON.stringify(journal));
  }
  return { said: step.value };
}

export const scripted = (log: string[]): Services => ({
  model: async (history) => {
    log.push("model");
    const last = history.at(-1)!;
    if (last.from === "user") return { call: { tool: "lookup", input: "order 7" } };
    if (last.text.startsWith("order 7")) return { call: { tool: "refund", input: "$40" } };
    return { say: `The refund: ${last.text}.` };
  },
  tools: {
    lookup: async (order) => {
      log.push("lookup");
      return `${order} arrived broken, $40`;
    },
    refund: async (amount) => {
      log.push("refund");
      return `${amount} sent back`;
    },
  },
});

if (import.meta.main) {
  const log: string[] = [];
  const store: Store = new Map();
  const task = "My lamp arrived broken";
  console.log("monday  ", await wake(store, scripted(log), task), log.splice(0));
  console.log("tuesday ", await wake(store, scripted(log), task), log.splice(0));
  console.log("friday  ", await wake(store, scripted(log), task, true), log.splice(0));
}
