// An order that lives across requests. Each request replays the journal, then gives one more answer.
import { effect, Fail, Kyoot, op } from "kyoot";
import * as Journal from "kyoot/journal";

type Declined = { readonly _tag: "Declined"; readonly reason: string };

const Ui = effect("ui", { ask: op<string, string>(), confirm: op<string, boolean>() });
const Payments = effect("payments", { charge: op<{ cents: number }, string, Declined>() });

export const order = Kyoot.gen(function* () {
  const items: string[] = [];
  while (true) {
    const item = yield* Ui.ask("Add an item, or 'done'");
    if (item === "done") break;
    items.push(item);
  }
  if (items.length === 0) return "empty cart";

  const cents = items.length * 1_200;
  if (!(yield* Ui.confirm(`Pay $${cents / 100} for ${items.join(", ")}?`))) return "cancelled";
  return `paid, receipt ${yield* Payments.charge({ cents })}`;
}).pipe(Fail.catchTag("Declined", ({ reason }) => `declined: ${reason}`));

/** What has to survive a restart: one journal per order, as JSON. */
export const db = new Map<string, string>();
export const charges: number[] = [];

export type Reply = { readonly question: string } | { readonly result: string };

export function request(id: string, answer?: string | boolean): Reply {
  const journal: Journal.Entry[] = JSON.parse(db.get(id) ?? "[]");
  let step = Journal.step(order, journal);

  if (answer !== undefined && !step.done) {
    if (step.key === "ui/ask" && typeof answer === "string") step = step.resume(answer);
    else if (step.key === "ui/confirm" && typeof answer === "boolean") step = step.resume(answer);
    else throw new Error(`unexpected answer to ${step.key}`);
  }
  while (!step.done && step.key === "payments/charge") {
    const { cents } = step.payload;
    step =
      cents > 3_000
        ? step.fail({ _tag: "Declined", reason: "over the limit" })
        : step.resume(`ch_${charges.push(cents)}`);
  }

  db.set(id, JSON.stringify(journal));
  return step.done ? { result: step.value } : { question: step.payload };
}

if (import.meta.main) {
  for (const answer of [undefined, "book", "pen", "done", true, undefined]) {
    console.log(answer ?? "(reload)", "→", request("order-1", answer));
  }
  for (const answer of ["desk", "lamp", "chair", "done", true]) request("order-2", answer);
  console.log("order-2 →", request("order-2"));
  console.log("charges:", charges);
}
