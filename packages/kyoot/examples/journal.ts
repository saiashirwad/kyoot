import { effect, Kyoot } from "../src/index.ts";
import * as Journal from "../src/journal.ts";

const Ask = effect<string, string>()("ui/ask");
const Confirm = effect<string, boolean>()("ui/confirm");
const Charge = effect<{ cents: number }, string>()("payments/charge");

export const order = Kyoot.gen(function* () {
  const items: string[] = [];
  while (true) {
    const item = yield* Ask("Add an item, or 'done'");
    if (item === "done") break;
    items.push(item);
  }
  if (items.length === 0) return "empty cart";

  const cents = items.length * 1_200;
  const ok = yield* Confirm(`Pay $${cents / 100} for ${items.join(", ")}?`);
  if (!ok) return "cancelled";

  const receipt = yield* Charge({ cents });
  return `paid, receipt ${receipt}`;
});

export const db = new Map<string, string>();
export const charges: number[] = [];
const charge = (cents: number) => (charges.push(cents), `ch_${charges.length}`);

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
    step = step.resume(charge(step.payload.cents));
  }

  db.set(id, JSON.stringify(journal));
  if (step.done) return { result: step.value };
  return { question: step.payload as string };
}

if (import.meta.main) {
  const id = "order-1";
  console.log(request(id));
  console.log(request(id, "book"));
  console.log(request(id, "pen"));
  console.log(request(id, "done"));
  console.log(request(id, true));
  console.log(request(id));
  console.log("charges:", charges);
  console.log("journal:", JSON.parse(db.get(id)!));
}
