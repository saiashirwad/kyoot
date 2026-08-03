import {
  Clock,
  effect,
  Fail,
  Fiber,
  Kyoot,
  Timeout,
  type Exit,
  type Kyoot as KyootT,
  type Op,
  type Payload,
  type Resume,
  type RowsOf,
} from "../src/index.ts";

type Expect<T extends true> = T;
type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type ValueOf<K> = K extends KyootT<infer A, any> ? A : never;

class FetchFailed {
  readonly _tag = "FetchFailed";
}

interface Greeter {
  greet(name: string): string;
}
const Greeter = effect<void, Greeter>()("env/greeter");

const GetTotal = effect<void, number>()("var/count/get");
const UpdateTotal = effect<number, void>()("var/count/update");

const Log = effect<string, void>()("log");
const Emit = effect<string, void>()("emit");
const ViaAsync = effect<void, number>()("async");

const mixed = Kyoot.gen(function* () {
  yield* Fail.fail(new FetchFailed());
  yield* ViaAsync();
  yield* Clock.sleep(1);
  yield* Kyoot.sync(() => 1);
  return "done";
});
type MixedRows = RowsOf<typeof mixed>;
type _mixedKeys = Expect<Equal<keyof MixedRows, "fail" | "async" | "clock/sleep">>;
type _mixedFail = Expect<Equal<MixedRows["fail"], Op<FetchFailed, never>>>;
type _mixedAsync = Expect<Equal<MixedRows["async"], Op<void, number>>>;
type _mixedClock = Expect<Equal<MixedRows["clock/sleep"], Op<number, void>>>;
type _mixedValue = Expect<Equal<ValueOf<typeof mixed>, string>>;

// @ts-expect-error runSync rejects clock rows
Kyoot.runSync(Clock.sleep(1));

// @ts-expect-error runSync names every unhandled key: Unhandled<"fail" | "async" | "clock/sleep">
Kyoot.runSync(mixed);

const syncProg = Kyoot.sync(() => 1);
type _syncRow = Expect<Equal<keyof RowsOf<typeof syncProg>, never>>;
const s1: number = Kyoot.runSync(syncProg);

// @ts-expect-error runSync names the unhandled failure
Kyoot.runSync(Fail.fail(new FetchFailed()));

const FetchLike = effect<string, Response>()("async");
const fp = FetchLike("https://example.com");
type _fpKeys = Expect<Equal<keyof RowsOf<typeof fp>, "async">>;
type _fpValue = Expect<Equal<ValueOf<typeof fp>, Response>>;

const timed = Fiber.timeout(100, Clock.sleep(1));
type Spawning = "fiber/fork" | "fiber/join" | "fiber/interrupt";
type _timedKeys = Expect<Equal<keyof RowsOf<typeof timed>, Spawning | "clock/sleep" | "fail">>;
type _timedFail = Expect<Equal<Payload<RowsOf<typeof timed>, "fail">, Timeout>>;

const greeted = Kyoot.gen(function* () {
  const g = yield* Greeter();
  return g.greet("kyoot");
}).pipe(Greeter.handle(() => Kyoot.succeed({ greet: (n) => `hi ${n}` })));
const g1: string = Kyoot.runSync(greeted);
// @ts-expect-error handle returns A, not a tuple
const g2: [string, Greeter] = Kyoot.runSync(greeted);

const handled = Kyoot.gen(function* () {
  yield* Fail.fail(new FetchFailed());
  return 1;
}).pipe(Fail.run);
const f1: Fail.Result<FetchFailed, number> = Kyoot.runSync(handled);

const counted = Kyoot.defer(() => {
  let total = 0;
  return Kyoot.gen(function* () {
    const t = yield* GetTotal();
    yield* UpdateTotal(t + 1);
    return yield* GetTotal();
  })
    .pipe(
      GetTotal.handle(() => Kyoot.succeed(total)),
      UpdateTotal.handle((n) =>
        Kyoot.sync(() => {
          total = n;
        }),
      ),
    )
    .map((v) => [v, total] as const);
});
const v1: readonly [number, number] = Kyoot.runSync(counted);

const emitted = Kyoot.defer(() => {
  const seen: string[] = [];
  return Kyoot.gen(function* () {
    yield* Emit("a");
    return 1;
  })
    .pipe(
      Emit.handle((s) =>
        Kyoot.sync(() => {
          seen.push(s);
        }),
      ),
    )
    .map((n) => [n, seen] as const);
});
const e1: readonly [number, string[]] = Kyoot.runSync(emitted);

const logOp = Log("hello");
type _logKeys = Expect<Equal<keyof RowsOf<typeof logOp>, "log">>;
type _logPayload = Expect<Equal<RowsOf<typeof logOp>["log"], Op<string, void>>>;
// @ts-expect-error runSync names the unhandled custom effect: Unhandled<"log">
Kyoot.runSync(logOp);

const Ask = effect<{ q: string }, number>()("ask");
const asked = Ask({ q: "n?" }).map((n) => n + 1);
type _askRow = Expect<Equal<RowsOf<typeof asked>, { ask: Op<{ q: string }, number> }>>;
const answered: number = asked.pipe(
  Ask.handle(({ q }) => Kyoot.succeed(q.length)),
  Kyoot.runSync,
);
// @ts-expect-error direct handle return is typed to the answer
Ask.handle(() => "no");
// @ts-expect-error the payload is typed by the declaration
Ask.handle(({ nope }) => 1);
const refused = asked.pipe(Ask.handle(() => Fail.fail("refused" as const)));
type _refusedRow = Expect<Equal<keyof RowsOf<typeof refused>, "fail">>;
const cached = asked.pipe(Ask.control(() => Kyoot.succeed("cached" as const)));
type _cachedValue = Expect<Equal<ValueOf<typeof cached>, number | "cached">>;

const retried = Kyoot.gen(function* () {
  yield* Fail.fail(new FetchFailed());
  return 1;
}).pipe(Fail.retry({ times: 3, delay: 10 }));
type _retryKeys = Expect<Equal<keyof RowsOf<typeof retried>, "fail" | "clock/sleep">>;
type _retryFail = Expect<Equal<Payload<RowsOf<typeof retried>, "fail">, FetchFailed>>;
type _retryValue = Expect<Equal<ValueOf<typeof retried>, number>>;

const pureMapped = ViaAsync().map((_) => 1);
type _pureMapKeys = Expect<Equal<keyof RowsOf<typeof pureMapped>, "async">>;
type _pureMapValue = Expect<Equal<ValueOf<typeof pureMapped>, number>>;

const neverMapped = ViaAsync().map(() => {
  throw new Error("boom");
});
type _neverMapKeys = Expect<Equal<keyof RowsOf<typeof neverMapped>, "async">>;
const forked = Fiber.fork(neverMapped);
type _forkKeys = Expect<Equal<keyof RowsOf<typeof forked>, "fiber/fork" | "async">>;

const flatMapped = Kyoot.succeed(1).flatMap((n) => Fail.fail(String(n)));
type _flatKeys = Expect<Equal<keyof RowsOf<typeof flatMapped>, "fail">>;
type _flatFail = Expect<Equal<RowsOf<typeof flatMapped>["fail"], Op<string, never>>>;

type _failRunValue = Expect<
  Equal<
    ValueOf<typeof handled>,
    Fail.Ok<number> | Fail.Err<Fail.FailCause<FetchFailed>> | Fail.Err<Fail.DefectCause>
  >
>;
type _failRunKeys = Expect<Equal<keyof RowsOf<typeof handled>, never>>;

const recovered = Kyoot.gen(function* () {
  yield* Fail.fail(new FetchFailed());
  return 1;
}).pipe(Fail.catchAll(() => Clock.sleep(1).map(() => "fallback" as const)));
type _catchAllValue = Expect<Equal<ValueOf<typeof recovered>, number | "fallback">>;
type _catchAllKeys = Expect<Equal<keyof RowsOf<typeof recovered>, "clock/sleep">>;

const Probe = effect<undefined, number>()("probe");
const slowSync = Probe(undefined).pipe(
  Probe.handle(() => Clock.sleep(1).map(() => 1)),
  Kyoot.ensuring(ViaAsync()),
);
type _asyncHandlerValue = Expect<Equal<ValueOf<typeof slowSync>, number>>;
type _asyncHandlerKeys = Expect<Equal<keyof RowsOf<typeof slowSync>, "async" | "clock/sleep">>;

class Tagged1 {
  readonly _tag = "One";
}
class Tagged2 {
  readonly _tag = "Two";
}
declare const flag: boolean;
const twoFails = Kyoot.gen(function* () {
  if (flag) yield* Fail.fail(new Tagged1());
  yield* Fail.fail(new Tagged2());
  return 1;
});
const oneLeft = twoFails.pipe(Fail.catchTag("One", () => Kyoot.succeed("r" as const)));
type _oneLeftFail = Expect<Equal<RowsOf<typeof oneLeft>["fail"], Op<Tagged2, never>>>;
type _oneLeftValue = Expect<Equal<ValueOf<typeof oneLeft>, number | "r">>;
const noneLeft = oneLeft.pipe(Fail.catchTag("Two", () => Kyoot.succeed(0)));
type _noneLeftKeys = Expect<Equal<keyof RowsOf<typeof noneLeft>, never>>;

const emittedOne = Emit("a");
type _emitRow = Expect<Equal<RowsOf<typeof emittedOne>, { emit: Op<string, void> }>>;

const scoped = Kyoot.succeed(1).pipe(Kyoot.ensuring(Clock.sleep(1)));
type _scopedKeys = Expect<Equal<keyof RowsOf<typeof scoped>, "clock/sleep">>;
const plainScoped = Kyoot.succeed(1).pipe(Kyoot.ensuring(Kyoot.sync(() => {})));
type _plainScopedKeys = Expect<Equal<keyof RowsOf<typeof plainScoped>, never>>;

const needsGreeter = Kyoot.gen(function* () {
  const g = yield* Greeter();
  if (g.greet("x") === "") yield* Fail.fail(new FetchFailed());
  yield* Clock.sleep(1);
  return 1;
});

const forkedNeedy = Fiber.fork(needsGreeter);
type _needyKeys = Expect<
  Equal<keyof RowsOf<typeof forkedNeedy>, "fiber/fork" | "env/greeter" | "clock/sleep">
>;
// @ts-expect-error runSync names what no handler answers: Unhandled<"fiber/fork" | "env/greeter" | "clock/sleep">
Kyoot.runSync(forkedNeedy);

const providedNeedy = forkedNeedy.pipe(Greeter.handle(() => Kyoot.succeed({ greet: (n) => n })));
type _providedNeedyKeys = Expect<
  Equal<keyof RowsOf<typeof providedNeedy>, "fiber/fork" | "clock/sleep">
>;

const ready = needsGreeter.pipe(Greeter.handle(() => Kyoot.succeed({ greet: (n) => n })));
const forkedReady = Fiber.fork(ready);
type _forkReadyKeys = Expect<Equal<keyof RowsOf<typeof forkedReady>, "fiber/fork" | "clock/sleep">>;
declare const needy: ValueOf<typeof forkedReady>;
const needyJoin = Fiber.join(needy);
type _joinKeys = Expect<
  Equal<keyof RowsOf<typeof needyJoin>, "fiber/join" | "fiber/interrupt" | "fail">
>;
type _joinFail = Expect<Equal<Payload<RowsOf<typeof needyJoin>, "fail">, FetchFailed>>;
type _joinValue = Expect<Equal<ValueOf<typeof needyJoin>, number>>;
type _awaitValue = Expect<
  Equal<ValueOf<ReturnType<typeof Fiber.wait<number, FetchFailed>>>, Exit<FetchFailed, number>>
>;

declare const pure: ValueOf<typeof forked>;
const pureJoin = Fiber.join(pure);
type _pureJoinKeys = Expect<Equal<keyof RowsOf<typeof pureJoin>, "fiber/join" | "fiber/interrupt">>;

const joined = Kyoot.gen(function* () {
  const fiber = yield* Fiber.fork(ready);
  return yield* Fiber.join(fiber);
}).pipe(Fail.run);
type _joinedValue = Expect<
  Equal<Extract<ValueOf<typeof joined>, { readonly ok: true }>, Fail.Ok<number>>
>;

const raced = Fiber.race(ready, Fail.fail("other" as const));
type _raceKeys = Expect<Equal<keyof RowsOf<typeof raced>, Spawning | "clock/sleep" | "fail">>;
type _raceFail = Expect<Equal<RowsOf<typeof raced>["fail"], Op<FetchFailed | "other", never>>>;
const allOf = Fiber.all([ready, ready]);
type _allKeys = Expect<Equal<keyof RowsOf<typeof allOf>, Spawning | "clock/sleep" | "fail">>;
type _allValue = Expect<Equal<ValueOf<typeof allOf>, number[]>>;
const none = Fiber.all([]);
type _noneKeys = Expect<Equal<keyof RowsOf<typeof none>, Spawning>>;

const Config = effect<void, { url: string }>()("env/config");
const DbQuery = effect<string, string>()("db/query");
const usesDb = DbQuery("select 1");
const provided = usesDb.pipe(
  DbQuery.handle((sql) =>
    Kyoot.gen(function* () {
      const { url } = yield* Config();
      yield* Kyoot.succeed(url);
      return sql;
    }),
  ),
);
type _providedRow = Expect<Equal<keyof RowsOf<typeof provided>, "env/config">>;
const wired = provided.pipe(Config.handle(() => Kyoot.succeed({ url: "" })));
type _wiredRow = Expect<Equal<keyof RowsOf<typeof wired>, never>>;
const backwards = usesDb.pipe(
  Config.handle(() => Kyoot.succeed({ url: "" })),
  DbQuery.handle((sql) => Config().map(() => sql)),
);
type _backwardsRow = Expect<Equal<keyof RowsOf<typeof backwards>, "env/config">>;

class Declined {
  readonly _tag = "Declined";
}
const Pay = effect<number, string, { fail: Op<Declined, never> }>()("pay");
type _payRow = Expect<Equal<keyof RowsOf<ReturnType<typeof Pay>>, "pay" | "fail">>;
Pay.control((_, resume) => resume.with(Fail.fail(new Declined())));
Pay.control((_, resume) => resume.with(Kyoot.succeed("ok")));
// @ts-expect-error a failure outside the contract
Pay.control((_, resume) => resume.with(Fail.fail("wrong type")));
// @ts-expect-error an effect the op site was not told about
Pay.control((_, resume) => resume.with(Log("x").map(() => "ok")));
const Plain = effect<number, string>()("plain");
// @ts-expect-error no contract: nothing may be handed back but a value
Plain.control((_, resume) => resume.with(Fail.fail(new Declined())));

const Recv = effect<{ readonly from: string }, number>()("recv");
const stepped = Kyoot.step(
  Kyoot.gen(function* () {
    yield* Fail.fail(new FetchFailed());
    return yield* Recv({ from: "inbox" });
  }),
);
if (!stepped.done) {
  type _stepKeys = Expect<Equal<typeof stepped.key, "recv" | "fail">>;
  // @ts-expect-error a step that may be a failure has no answer until its key is known
  stepped.resume(1);
  switch (stepped.key) {
    case "recv": {
      type _stepPayload = Expect<Equal<typeof stepped.payload, { readonly from: string }>>;
      type _stepAnswer = Expect<Equal<Parameters<typeof stepped.resume>[0], number>>;
      // @ts-expect-error resume is typed to the answer of the pending key
      stepped.resume("one");
      const after = stepped.resume(1);
      if (after.done) {
        type _stepValue = Expect<Equal<typeof after.value, number>>;
        // @ts-expect-error a finished step has nothing to resume
        after.resume(2);
      }
      break;
    }
    case "fail": {
      type _stepFail = Expect<Equal<typeof stepped.payload, FetchFailed>>;
      // @ts-expect-error a failure cannot be resumed
      stepped.resume(undefined);
      break;
    }
    default: {
      const _exhaustive: never = stepped;
    }
  }
  const cancelled = stepped.cancel();
  type _cancelValue = Expect<
    Equal<Extract<typeof cancelled, { readonly done: true }>["value"], undefined>
  >;
}

const askStep = Kyoot.step(asked);
if (!askStep.done) {
  type _askPayload = Expect<Equal<typeof askStep.payload, { q: string }>>;
  askStep.resume(1);
  // @ts-expect-error a pending ask is answered with a number
  askStep.resume("one");
}

const answeredRow = asked.pipe(Ask.handle(({ q }) => Kyoot.succeed(q.length)));
type _answeredRow = Expect<Equal<keyof RowsOf<typeof answeredRow>, never>>;
// @ts-expect-error handle types return value from the declaration
asked.pipe(Ask.handle(() => "no"));

const Echo = effect<string, string>()("echo");
// @ts-expect-error annotated params must match the declaration (#50)
Echo.control((_p: number, resume: Resume<number>) => resume(42));
// @ts-expect-error an annotated payload must match the declaration
Echo.handle((_p: number) => "x");
// @ts-expect-error an annotated resume must match the declaration
Echo.control((_p, resume: Resume<number>) => resume(1));

const GroupPeek = effect<void, number>()("group/peek");
const GroupPoke = effect<string, void>()("group/poke");
const both = Kyoot.gen(function* () {
  yield* GroupPoke("x");
  return yield* GroupPeek();
});
type _bothRows = Expect<Equal<keyof RowsOf<typeof both>, "group/peek" | "group/poke">>;
const grouped = both.pipe(
  GroupPeek.handle(() => Kyoot.succeed(1)),
  GroupPoke.handle((s) => Kyoot.succeed(s.length === 0 ? undefined : undefined)),
);
type _grouped = Expect<Equal<RowsOf<typeof grouped>, {}>>;

const logging = both.pipe(
  GroupPeek.handle(() => Fail.fail("no" as const)),
  GroupPoke.handle(() => Kyoot.succeed(undefined)),
);
type _logging = Expect<Equal<keyof RowsOf<typeof logging>, "fail">>;
// @ts-expect-error answer is typed from the declaration
GroupPeek.handle(() => "one");
// @ts-expect-error the payload is typed by the declaration
GroupPeek.handle((_p: number) => 1);
// @ts-expect-error an annotated payload must match the declaration
GroupPoke.handle((_s: number) => {});
const Other = effect<void, string>()("group/peek");
Other().pipe(
  // @ts-expect-error the program's row must hold the group's effects at their declared types
  GroupPeek.handle(() => Kyoot.succeed(1)),
  GroupPoke.handle(() => Kyoot.succeed(undefined)),
);

declare const first: boolean;
const PickLow = effect<"low", 1 | 2>()("pick");
const PickHigh = effect<"high", 2 | 3>()("pick");
const twoAsks = Kyoot.gen(function* () {
  if (first) return yield* PickLow("low");
  return yield* PickHigh("high");
});
type _twoAsksRow = Expect<Equal<RowsOf<typeof twoAsks>, { pick: Op<"low" | "high", 2> }>>;

const loose: KyootT<number, { fail: Op<FetchFailed | Declined, never> }> = Kyoot.succeed(1);
// @ts-expect-error a row cannot hold a bare payload
type _bareRow = KyootT<number, { fail: FetchFailed }>;

const handledStep = Kyoot.step(Kyoot.succeed(1));
type _handledStep = Expect<
  Equal<typeof handledStep, { readonly done: true; readonly value: number }>
>;
