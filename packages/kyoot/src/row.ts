/**
 * One operation: its name, what it sends, what it gets back, and how it can fail. A row is a union
 * of these. It is the part of a program's type that says which effects it performs.
 */
export interface Op<Key extends string, out P, in A, in E = never> {
  readonly key: Key;
  readonly payload: P;
  readonly resume: (answer: A) => void;
  readonly fail: (error: E) => void;
}

/** The widest op, and so the bound of every row. A and E are inputs, so it takes neither. */
export type Row = Op<string, unknown, never>;

/** The name of a failure. A declared op has a slash in its name, so none can have this one. */
export const FAIL = "fail";
export type FailOp<E> = Op<typeof FAIL, E, never>;
export type AnyEffect = Op<`${string}/${string}`, unknown, never>;

/** The row of something that can fail with E, which is empty if E is `never`. */
export type FailRow<E> = [E] extends [never] ? never : FailOp<E>;
export type FailureOf<S extends Row> = S extends FailOp<infer E> ? E : never;
export type WithoutFail<S extends Row> = Exclude<S, FailOp<unknown>>;

/** `unknown` if the row holds nothing but `Allowed`, else an error that names the rest. */
export type Only<S extends Row, Allowed extends Row = never> = [Exclude<S, Allowed>] extends [never]
  ? unknown
  : { readonly "unhandled effects": Exclude<S, Allowed>["key"] };

/**
 * What is left of a row once `Handled` is handled. A handler answers by name, so it would also be
 * given an op that shares the name but not the signature. Such an op turns into one that nothing
 * can handle, and the program can't run.
 */
export type Without<S extends Row, Handled extends Row> = S extends { readonly key: Handled["key"] }
  ? S extends Handled
    ? never
    : Op<`'${S["key"]}' is declared twice, with different types`, unknown, never>
  : S;
