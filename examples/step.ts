// A checkout that asks for its next event. Whoever drives it decides where the events come from.
import { effect, Kyoot, op } from "kyoot";

type Event =
  | { readonly type: "add"; readonly sku: string }
  | { readonly type: "pay" }
  | { readonly type: "paid" }
  | { readonly type: "cancel" };

const Events = effect("events", { next: op<void, Event>() });

const shopping = Kyoot.gen(function* () {
  const cart: string[] = [];
  while (true) {
    const event = yield* Events.next();
    if (event.type === "add") cart.push(event.sku);
    if (event.type === "pay") return cart;
  }
});

const paying = (cart: readonly string[]) =>
  Kyoot.gen(function* () {
    while ((yield* Events.next()).type !== "paid");
    return `paid for ${cart.join(", ")}`;
  });

/** Gets every event first, so that no state has to know about cancelling. */
const cancellable = Events.next.control(function* (_, resume) {
  const event = yield* Events.next();
  return event.type === "cancel" ? "cancelled" : yield* resume(event);
});

const checkout = (log: string[]) =>
  Kyoot.gen(function* () {
    try {
      return yield* paying(yield* shopping);
    } finally {
      log.push("closed");
    }
  }).pipe(cancellable);

export const drive = (events: Iterable<Event>, log: string[] = []) => {
  let step = Kyoot.step(checkout(log));
  for (const event of events) {
    if (step.done) break;
    step = step.resume(event);
  }
  if (step.done) return step.value;
  step.cancel();
  return "abandoned";
};

if (import.meta.main) {
  const add = { type: "add", sku: "book" } as const;
  console.log(drive([add, { type: "pay" }, { type: "paid" }]));
  console.log(drive([add, { type: "cancel" }]));
  console.log(drive([add]));
}
