type Swap = (value: object, walk: (value: unknown) => unknown) => unknown;

const isPlain = (value: object) => {
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
};

const copy = (value: unknown, swap: Swap): unknown => {
  const seen = new Map<unknown, unknown>();
  const walk = (v: unknown): unknown => {
    if (typeof v !== "object" || v === null) return v;
    if (seen.has(v)) return seen.get(v);
    seen.set(v, "[Circular]");
    const swapped = swap(v, walk);
    if (swapped !== v || !(Array.isArray(v) || isPlain(v))) {
      seen.set(v, swapped);
      return swapped;
    }
    const out: any = Array.isArray(v) ? [...v] : { ...v };
    seen.set(v, out);
    for (const key of Object.keys(out)) out[key] = walk(out[key]);
    return out;
  };
  return walk(value);
};

export const copyOf = (value: unknown): unknown => copy(value, (v) => v);

export const toData = (value: unknown): unknown => copy(value, errorToData);

export const fromData = (value: unknown): unknown => copy(value, dataToError);

const ERROR = "kyoot/error";

interface ErrorData {
  readonly [ERROR]: object;
  readonly fields: object;
}

/** A plain object that looks like an ErrorData, but isn't one: `fields` are its own properties. */
interface LookalikeData {
  readonly [ERROR]: null;
  readonly fields: object;
}

const isData = (value: object): value is ErrorData | LookalikeData => ERROR in value;

const mapFields = (fields: object, walk: (value: unknown) => unknown) =>
  Object.fromEntries(Object.entries(fields).map(([key, v]) => [key, walk(v)]));

const storable = (value: unknown) => {
  try {
    JSON.stringify(value);
    return true;
  } catch {
    return false;
  }
};

const errorToData: Swap = (value, walk) => {
  if (!(value instanceof Error)) {
    return isPlain(value) && isData(value)
      ? { [ERROR]: null, fields: mapFields(value, walk) }
      : value;
  }
  const error = value as Error & { readonly [key: string]: unknown };
  // One field JSON can't hold, such as a socket, must not make the whole journal unsaveable.
  const keep = (entries: ReadonlyArray<readonly [string, unknown]>) =>
    Object.fromEntries(
      entries.map(([key, v]) => [key, walk(v)] as const).filter(([, v]) => storable(v)),
    );
  const fields = Object.entries(
    Object(typeof error.toJSON === "function" ? error.toJSON() : error) as object,
  );
  const hidden = ["name", "message", "stack", "cause", "errors"].filter(
    (key) => key in error && !fields.some(([field]) => field === key),
  );
  return { [ERROR]: keep(hidden.map((key) => [key, error[key]])), fields: keep(fields) };
};

const dataToError: Swap = (value, walk) => {
  if (!isData(value)) return value;
  const fields = mapFields(value.fields, walk);
  if (value[ERROR] === null) return fields;
  const error = new Error();
  delete error.stack;
  Object.assign(error, fields);
  for (const [key, v] of Object.entries(value[ERROR])) {
    Object.defineProperty(error, key, { value: walk(v), writable: true, configurable: true });
  }
  return error;
};
