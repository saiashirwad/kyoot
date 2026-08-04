import {
  Clock,
  effect,
  Fail,
  Fiber,
  Kyoot,
  Timeout,
  FAIL_ID,
  type Exit,
  type FailOp,
  type Interrupted,
  type ForkOp,
  type InterruptOp,
  type JoinOp,
  type Kyoot as KyootT,
  type Op,
  type OpId,
  type PayloadOf,
  type Resume,
  type Row,
  type RowsOf,
  type SleepOp,
  type Spawning,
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
const GreeterId = Symbol("env/greeter");
const Greeter = effect<void, Greeter>()(GreeterId, "env/greeter");

const GetTotalId = Symbol("var/count/get");
const GetTotal = effect<void, number>()(GetTotalId, "var/count/get");
const UpdateTotalId = Symbol("var/count/update");
const UpdateTotal = effect<number, void>()(UpdateTotalId, "var/count/update");

const LogId = Symbol("log");
const Log = effect<string, void>()(LogId, "log");
const EmitId = Symbol("emit");
const Emit = effect<string, void>()(EmitId, "emit");
const ViaAsyncId = Symbol("async");
const ViaAsync = effect<void, number>()(ViaAsyncId, "async");

const mixed = Kyoot.gen(function* () {
  yield* Fail.fail(new FetchFailed());
  yield* ViaAsync();
  yield* Clock.sleep(1);
  yield* Kyoot.sync(() => 1);
  return "done";
});
type MixedRows = RowsOf<typeof mixed>;
type _mixedRows = Expect<
  Equal<
    MixedRows,
    FailOp<FetchFailed> | Op<OpId<typeof ViaAsyncId, "async">, void, number> | SleepOp
  >
>;
type _mixedFail = Expect<
  Equal<
    PayloadOf<Extract<MixedRows, { readonly _id: { readonly _id: typeof FAIL_ID } }>>,
    FetchFailed
  >
>;
type _mixedValue = Expect<Equal<ValueOf<typeof mixed>, string>>;

// @ts-expect-error runSync rejects clock rows
Kyoot.runSync(Clock.sleep(1));

// @ts-expect-error runSync names every unhandled effect
Kyoot.runSync(mixed);

const syncProg = Kyoot.sync(() => 1);
type _syncRow = Expect<Equal<RowsOf<typeof syncProg>, never>>;
const s1: number = Kyoot.runSync(syncProg);

// @ts-expect-error runSync names the unhandled failure
Kyoot.runSync(Fail.fail(new FetchFailed()));

const FetchLikeId = Symbol("async");
const FetchLike = effect<string, Response>()(FetchLikeId, "async");
const fp = FetchLike("https://example.com");
type _fpRow = Expect<
  Equal<RowsOf<typeof fp>, Op<OpId<typeof FetchLikeId, "async">, string, Response>>
>;
type _fpValue = Expect<Equal<ValueOf<typeof fp>, Response>>;

const timed = Fiber.timeout(100, Clock.sleep(1));
type _timedRow = Expect<Equal<RowsOf<typeof timed>, Spawning | SleepOp | FailOp<Timeout>>>;
type _timedFail = Expect<
  Equal<
    PayloadOf<Extract<RowsOf<typeof timed>, { readonly _id: { readonly _id: typeof FAIL_ID } }>>,
    Timeout
  >
>;

const greeted = Kyoot.gen(function* () {
  const g = yield* Greeter();
  return g.greet("kyoot");
}).pipe(Greeter.handle(() => Kyoot.succeed({ greet: (n: string) => `hi ${n}` })));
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
type _logRow = Expect<Equal<RowsOf<typeof logOp>, Op<OpId<typeof LogId, "log">, string, void>>>;
// @ts-expect-error runSync names the unhandled custom effect
Kyoot.runSync(logOp);

const AskId = Symbol("ask");
const Ask = effect<{ q: string }, number>()(AskId, "ask");
const asked = Ask({ q: "n?" }).map((n) => n + 1);
type _askRow = Expect<
  Equal<RowsOf<typeof asked>, Op<OpId<typeof AskId, "ask">, { q: string }, number>>
>;
const answered: number = asked.pipe(
  Ask.handle(({ q }) => Kyoot.succeed(q.length)),
  Kyoot.runSync,
);
// @ts-expect-error direct handle return is typed to the answer
Ask.handle(() => "no");
// @ts-expect-error the payload is typed by the declaration
Ask.handle(({ nope }) => 1);
const refused = asked.pipe(Ask.handle(() => Fail.fail("refused" as const)));
type _refusedRow = Expect<Equal<RowsOf<typeof refused>, FailOp<"refused">>>;
const cached = asked.pipe(Ask.control(() => Kyoot.succeed("cached" as const)));
type _cachedValue = Expect<Equal<ValueOf<typeof cached>, number | "cached">>;

const retried = Kyoot.gen(function* () {
  yield* Fail.fail(new FetchFailed());
  return 1;
}).pipe(Fail.retry({ times: 3, delay: 10 }));
type _retryRow = Expect<Equal<RowsOf<typeof retried>, FailOp<FetchFailed> | SleepOp>>;
type _retryValue = Expect<Equal<ValueOf<typeof retried>, number>>;

const pureMapped = ViaAsync().map((_) => 1);
type _pureMapRow = Expect<
  Equal<RowsOf<typeof pureMapped>, Op<OpId<typeof ViaAsyncId, "async">, void, number>>
>;
type _pureMapValue = Expect<Equal<ValueOf<typeof pureMapped>, number>>;

const neverMapped = ViaAsync().map(() => {
  throw new Error("boom");
});
type _neverMapRow = Expect<
  Equal<RowsOf<typeof neverMapped>, Op<OpId<typeof ViaAsyncId, "async">, void, number>>
>;
const forked = Fiber.fork(neverMapped);
type _forkRow = Expect<
  Equal<RowsOf<typeof forked>, ForkOp | Op<OpId<typeof ViaAsyncId, "async">, void, number>>
>;

const flatMapped = Kyoot.succeed(1).flatMap((n) => Fail.fail(String(n)));
type _flatRow = Expect<Equal<RowsOf<typeof flatMapped>, FailOp<string>>>;

type _failRunValue = Expect<Equal<ValueOf<typeof handled>, Fail.Result<FetchFailed, number>>>;
type _failRunRow = Expect<Equal<RowsOf<typeof handled>, never>>;

const recovered = Kyoot.gen(function* () {
  yield* Fail.fail(new FetchFailed());
  return 1;
}).pipe(Fail.catchAll(() => Clock.sleep(1).map(() => "fallback" as const)));
type _catchAllValue = Expect<Equal<ValueOf<typeof recovered>, number | "fallback">>;
type _catchAllRow = Expect<Equal<RowsOf<typeof recovered>, SleepOp>>;

const ProbeId = Symbol("probe");
const Probe = effect<undefined, number>()(ProbeId, "probe");
const slowSync = Probe(undefined).pipe(
  Probe.handle(() => Clock.sleep(1).map(() => 1)),
  Kyoot.ensuring(ViaAsync()),
);
type _asyncHandlerValue = Expect<Equal<ValueOf<typeof slowSync>, number>>;
type _asyncHandlerRow = Expect<
  Equal<RowsOf<typeof slowSync>, SleepOp | Op<OpId<typeof ViaAsyncId, "async">, void, number>>
>;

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
type _oneLeftRow = Expect<Equal<RowsOf<typeof oneLeft>, FailOp<Tagged2>>>;
type _oneLeftValue = Expect<Equal<ValueOf<typeof oneLeft>, number | "r">>;
const noneLeft = oneLeft.pipe(Fail.catchTag("Two", () => Kyoot.succeed(0)));
type _noneLeftRow = Expect<Equal<RowsOf<typeof noneLeft>, never>>;

class Detailed {
  readonly _tag = "Detailed";
  readonly detail: string = "";
}
type Other = { readonly _tag: "Detailed"; readonly detail: number };
const detailed = Fail.fail(new Detailed());
const byTag = detailed.pipe(Fail.catchTag("Detailed", (e: Detailed) => Kyoot.succeed(e.detail)));
type _byTagValue = Expect<Equal<ValueOf<typeof byTag>, string>>;
const wider = detailed.pipe(Fail.catchAll((e: Detailed | string) => Kyoot.succeed(e)));
type _widerRow = Expect<Equal<RowsOf<typeof wider>, never>>;
// @ts-expect-error an annotated error must match what the program fails with
detailed.pipe(Fail.catchAll((e: string) => Kyoot.succeed(e)));
// @ts-expect-error an annotated error must match the failure with that tag
detailed.pipe(Fail.catchTag("Detailed", (e: Other) => Kyoot.succeed(e.detail)));
// @ts-expect-error an annotated error must match when it is rewritten too
detailed.pipe(Fail.mapError((e: string) => e.length));
// @ts-expect-error an annotated error must match when it is only observed
detailed.pipe(Fail.intercept((e: string, next) => next(e)));
const observed = detailed.pipe(Fail.intercept((e: Detailed, next) => next(e)));
type _observedRow = Expect<Equal<RowsOf<typeof observed>, FailOp<Detailed>>>;
// A handler that assumes nothing about the error fits a program whose row isn't known yet.
const orNull = <A, S extends Row>(k: KyootT<A, S>) =>
  k.pipe(
    Fail.catchTag("Detailed", () => Kyoot.succeed(null)),
    Fail.catchAll(() => Kyoot.succeed(null)),
  );

const emittedOne = Emit("a");
type _emitRow = Expect<
  Equal<RowsOf<typeof emittedOne>, Op<OpId<typeof EmitId, "emit">, string, void>>
>;

const scoped = Kyoot.succeed(1).pipe(Kyoot.ensuring(Clock.sleep(1)));
type _scopedRow = Expect<Equal<RowsOf<typeof scoped>, SleepOp>>;
const plainScoped = Kyoot.succeed(1).pipe(Kyoot.ensuring(Kyoot.sync(() => {})));
type _plainScopedRow = Expect<Equal<RowsOf<typeof plainScoped>, never>>;

const needsGreeter = Kyoot.gen(function* () {
  const g = yield* Greeter();
  if (g.greet("x") === "") yield* Fail.fail(new FetchFailed());
  yield* Clock.sleep(1);
  return 1;
});

const forkedNeedy = Fiber.fork(needsGreeter);
type _needyRow = Expect<
  Equal<
    RowsOf<typeof forkedNeedy>,
    ForkOp | Op<OpId<typeof GreeterId, "env/greeter">, void, Greeter> | SleepOp
  >
>;
// @ts-expect-error runSync names what no handler answers
Kyoot.runSync(forkedNeedy);

const providedNeedy = forkedNeedy.pipe(
  Greeter.handle(() => Kyoot.succeed({ greet: (n: string) => n })),
);
type _providedNeedyRow = Expect<Equal<RowsOf<typeof providedNeedy>, ForkOp | SleepOp>>;

const ready = needsGreeter.pipe(Greeter.handle(() => Kyoot.succeed({ greet: (n: string) => n })));
const forkedReady = Fiber.fork(ready);
type _forkReadyRow = Expect<Equal<RowsOf<typeof forkedReady>, ForkOp | SleepOp>>;
declare const needy: ValueOf<typeof forkedReady>;
const needyJoin = Fiber.join(needy);
type _joinRow = Expect<Equal<RowsOf<typeof needyJoin>, JoinOp | InterruptOp | FailOp<FetchFailed>>>;
type _joinValue = Expect<Equal<ValueOf<typeof needyJoin>, number>>;
type _awaitValue = Expect<
  Equal<
    ValueOf<ReturnType<typeof Fiber.wait<number, FetchFailed>>>,
    Exit<FetchFailed, number, Interrupted>
  >
>;

declare const pure: ValueOf<typeof forked>;
const pureJoin = Fiber.join(pure);
type _pureJoinRow = Expect<Equal<RowsOf<typeof pureJoin>, JoinOp | InterruptOp>>;

const joined = Kyoot.gen(function* () {
  const fiber = yield* Fiber.fork(ready);
  return yield* Fiber.join(fiber);
}).pipe(Fail.run);
type _joinedValue = Expect<
  Equal<Extract<ValueOf<typeof joined>, { readonly ok: true }>, Fail.Ok<number>>
>;

const raced = Fiber.race(ready, Fail.fail("other" as const));
type _raceRow = Expect<
  Equal<RowsOf<typeof raced>, Spawning | SleepOp | FailOp<FetchFailed | "other">>
>;
const allOf = Fiber.all([ready, ready]);
type _allRow = Expect<Equal<RowsOf<typeof allOf>, Spawning | SleepOp | FailOp<FetchFailed>>>;
type _allValue = Expect<Equal<ValueOf<typeof allOf>, number[]>>;
const none = Fiber.all([]);
type _noneRow = Expect<Equal<RowsOf<typeof none>, Spawning>>;

const ConfigId = Symbol("env/config");
const Config = effect<void, { url: string }>()(ConfigId, "env/config");
const DbQueryId = Symbol("db/query");
const DbQuery = effect<string, string>()(DbQueryId, "db/query");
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
type _providedRow = Expect<
  Equal<RowsOf<typeof provided>, Op<OpId<typeof ConfigId, "env/config">, void, { url: string }>>
>;
const wired = provided.pipe(Config.handle(() => Kyoot.succeed({ url: "" })));
type _wiredRow = Expect<Equal<RowsOf<typeof wired>, never>>;
const backwards = usesDb.pipe(
  Config.handle(() => Kyoot.succeed({ url: "" })),
  DbQuery.handle((sql) => Config().map(() => sql)),
);
type _backwardsRow = Expect<
  Equal<RowsOf<typeof backwards>, Op<OpId<typeof ConfigId, "env/config">, void, { url: string }>>
>;

class Declined {
  readonly _tag = "Declined";
}
const PayId = Symbol("pay");
const Pay = effect<number, string, Fail.FailRow<Declined>>()(PayId, "pay");
type _payRow = Expect<
  Equal<
    RowsOf<ReturnType<typeof Pay>>,
    Op<OpId<typeof PayId, "pay">, number, string> | FailOp<Declined>
  >
>;
Pay.control((_, resume) => resume.with(Fail.fail(new Declined())));
Pay.control((_, resume) => resume.with(Kyoot.succeed("ok")));
// @ts-expect-error a failure outside the contract
Pay.control((_, resume) => resume.with(Fail.fail("wrong type")));
// @ts-expect-error an effect the op site was not told about
Pay.control((_, resume) => resume.with(Log("x").map(() => "ok")));
const PlainId = Symbol("plain");
const Plain = effect<number, string>()(PlainId, "plain");
// @ts-expect-error no contract: nothing may be handed back but a value
Plain.control((_, resume) => resume.with(Fail.fail(new Declined())));

const RecvId = Symbol("recv");
const Recv = effect<{ readonly from: string }, number>()(RecvId, "recv");
const stepped = Kyoot.step(
  Kyoot.gen(function* () {
    yield* Fail.fail(new FetchFailed());
    return yield* Recv({ from: "inbox" });
  }),
);
if (!stepped.done) {
  type _stepIds = Expect<Equal<typeof stepped._id, typeof RecvId | typeof FAIL_ID>>;
  type _stepKeys = Expect<Equal<typeof stepped.key, "recv" | "fail">>;
  // @ts-expect-error a step that may be a failure has no answer until its key is known
  stepped.resume(1);
  switch (stepped._id) {
    case RecvId: {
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
    case FAIL_ID: {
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
type _answeredRow = Expect<Equal<RowsOf<typeof answeredRow>, never>>;
// @ts-expect-error handle types return value from the declaration
asked.pipe(Ask.handle(() => "no"));

const EchoId = Symbol("echo");
const Echo = effect<string, string>()(EchoId, "echo");
// @ts-expect-error annotated params must match the declaration (#50)
Echo.control((_p: number, resume: Resume<number>) => resume(42));
// @ts-expect-error an annotated payload must match the declaration
Echo.handle((_p: number) => "x");
// @ts-expect-error an annotated resume must match the declaration
Echo.control((_p, resume: Resume<number>) => resume(1));

const GroupPeekId = Symbol("group/peek");
const GroupPeek = effect<void, number>()(GroupPeekId, "group/peek");
const GroupPokeId = Symbol("group/poke");
const GroupPoke = effect<string, void>()(GroupPokeId, "group/poke");
const both = Kyoot.gen(function* () {
  yield* GroupPoke("x");
  return yield* GroupPeek();
});
type _bothRows = Expect<
  Equal<
    RowsOf<typeof both>,
    | Op<OpId<typeof GroupPeekId, "group/peek">, void, number>
    | Op<OpId<typeof GroupPokeId, "group/poke">, string, void>
  >
>;
const grouped = both.pipe(
  GroupPeek.handle(() => Kyoot.succeed(1)),
  GroupPoke.handle((s) => Kyoot.succeed(s.length === 0 ? undefined : undefined)),
);
type _grouped = Expect<Equal<RowsOf<typeof grouped>, never>>;

const logging = both.pipe(
  GroupPeek.handle(() => Fail.fail("no" as const)),
  GroupPoke.handle(() => Kyoot.succeed(undefined)),
);
type _logging = Expect<Equal<RowsOf<typeof logging>, FailOp<"no">>>;
// @ts-expect-error answer is typed from the declaration
GroupPeek.handle(() => "one");
// @ts-expect-error the payload is typed by the declaration
GroupPeek.handle((_p: number) => 1);
// @ts-expect-error an annotated payload must match the declaration
GroupPoke.handle((_s: number) => {});
const OtherId = Symbol("group/peek");
const Other = effect<void, string>()(OtherId, "group/peek");
const otherHandled = Other().pipe(
  GroupPeek.handle(() => Kyoot.succeed(1)),
  GroupPoke.handle(() => Kyoot.succeed(undefined)),
);
type _otherRow = Expect<
  Equal<RowsOf<typeof otherHandled>, Op<OpId<typeof OtherId, "group/peek">, void, string>>
>;
// @ts-expect-error Other shares the display name but not the token, so it is still unhandled
Kyoot.runSync(otherHandled);

declare const first: boolean;
const PickId = Symbol("pick");
const PickLow = effect<"low", 1 | 2>()(PickId, "pick");
const PickHigh = effect<"high", 2 | 3>()(PickId, "pick");
const twoAsks = Kyoot.gen(function* () {
  if (first) return yield* PickLow("low");
  return yield* PickHigh("high");
});
type _twoAsksRow = Expect<
  Equal<
    RowsOf<typeof twoAsks>,
    Op<OpId<typeof PickId, "pick">, "low", 1 | 2> | Op<OpId<typeof PickId, "pick">, "high", 2 | 3>
  >
>;

const loose: KyootT<number, FailOp<FetchFailed | Declined>> = Kyoot.succeed(1);
// @ts-expect-error a row cannot hold a bare payload
type _bareRow = KyootT<number, FetchFailed>;

const handledStep = Kyoot.step(Kyoot.succeed(1));
type _handledStep = Expect<
  Equal<typeof handledStep, { readonly done: true; readonly value: number }>
>;
