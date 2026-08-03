export interface Op<Id, out P, in A> {
  readonly _id: Id;
  readonly payload: P;
  readonly resume: (answer: A) => void;
}

/**
 * Structural supertype for "is an op". NB: `Op<any, any, any>` does NOT work
 * here: with `in A` variance, Op<Id, E, never> is not assignable to it.
 */
export interface AnyOp {
  readonly _id: unknown;
  readonly payload: unknown;
  readonly resume: (answer: never) => void;
}

/** Row = union of op types. Empty program has row `never`. */
export type Row = AnyOp;
export type RowU = Row;

/** Effect identity: the unique token plus the display-name literal. */
export type OpId<Token, Name extends string> = {
  readonly _id: Token;
  readonly _name: Name;
};

export type TokenOf<O> = O extends { readonly _id: { readonly _id: infer T } }
  ? T
  : O extends { readonly _id: infer T }
    ? T
    : never;

export type NameOf<O> = O extends { readonly _id: { readonly _name: infer N } }
  ? N
  : O extends { readonly _name: infer N }
    ? N
    : string;

export type PayloadOf<O> = O extends { readonly payload: infer P } ? P : never;

export type AnswerOf<O> = O extends { readonly resume: (answer: infer A) => void } ? A : never;

type Unhandled<S> = { readonly "unhandled effects": S };

export type OnlyU<S> = [S] extends [never] ? unknown : Unhandled<S>;

export type OnlySubset<S, Allow> = [Exclude<S, Allow>] extends [never]
  ? unknown
  : Unhandled<Exclude<S, Allow>>;
