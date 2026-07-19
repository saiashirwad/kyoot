import {
  catchDefect,
  ensuring,
  gen,
  isKyoot,
  lift,
  makeHandler,
  makeIntercept,
  op,
  unit,
  type Body,
  type BodyRow,
} from "../core.ts";
import type { Kyoot } from "../model.ts";
import type { MergeAll, Op, Payload, Row } from "../types.ts";

type Finalizer = () => unknown;

export interface ResourceOp<O extends Row = {}, C extends Row = {}> {
  readonly _?: (c: C) => void;
  readonly open: Kyoot<unknown, O>;
  readonly close: (r: any) => unknown;
}

export const acquire = <R, S extends Row, C>(
  open: Kyoot<R, S>,
  close: (r: R) => C,
): Kyoot<R, MergeAll<S | { resource: Op<ResourceOp<S, BodyRow<C>>, unknown> }>> =>
  op<unknown>()("resource", { open, close: lift(close) }) as never;

export const intercept = <
  O extends Row = {},
  C extends Row = {},
  Ret extends Body<unknown> = Body<unknown>,
>(
  f: (
    payload: ResourceOp<O, C>,
    next: (
      payload: ResourceOp<O, C>,
    ) => Kyoot<unknown, { resource: Op<ResourceOp<O, C>, unknown> }>,
  ) => Ret,
) => makeIntercept<"resource", ResourceOp<O, C>, unknown>("resource")(f);

const finalize = (finalizers: readonly Finalizer[]) =>
  gen(function* () {
    let failed: { defect: unknown } | undefined;
    const record = (defect: unknown) => ((failed ??= { defect }), unit);
    for (let i = finalizers.length - 1; i >= 0; i--) {
      let r: unknown;
      try {
        r = finalizers[i]!();
      } catch (defect) {
        record(defect);
        continue;
      }
      if (isKyoot(r)) yield* r.pipe(catchDefect(record));
    }
    if (failed !== undefined) throw failed.defect;
  });

type ReleaseRow<R> = R extends ResourceOp<any, infer C> ? C : never;

export const run = <A, S extends Row & { resource?: Op<ResourceOp<any, any>, unknown> }>(
  k: Kyoot<A, S>,
): Kyoot<A, MergeAll<Omit<S, "resource"> | ReleaseRow<Payload<S, "resource">>>> =>
  gen(function* () {
    const finalizers: Finalizer[] = [];
    const scope = makeHandler("resource", k, (res: ResourceOp, resume) =>
      resume.with(
        res.open.map((r) => {
          finalizers.push(() => res.close(r));
          return r;
        }) as never,
      ),
    );
    return yield* scope.pipe(ensuring(finalize(finalizers)));
  }) as never;
