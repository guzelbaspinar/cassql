import { CassqlValidationError } from "./errors";
import { describeInput, isPlainObject } from "./validate";
import type { Primitive } from "./conditions";

/**
 * Trusted operator helpers.
 *
 * In strict mode (the default) a plain object such as `{ $gt: 1 }` is rejected, because it is
 * indistinguishable from the same object parsed out of request JSON. The helpers below build
 * the same operator objects but mark them with a non-enumerable, symbol-keyed property. JSON
 * (or any other data format) can never produce a symbol key, so a marked object can only come
 * from application code — strict mode accepts it, and keeps rejecting everything else.
 *
 * The values passed to a helper are always sent as bind parameters (`?`); only the operator
 * itself is trusted.
 *
 * The marker uses `Symbol.for(...)` so objects built by the CommonJS and the ESM copy of the
 * package (dual-package installs) are recognised by both.
 */
const TRUSTED = Symbol.for("@guzelbaspinar/cassql/trusted-operator");

function trusted<T extends object>(obj: T): Readonly<T> {
  Object.defineProperty(obj, TRUSTED, { value: true, enumerable: false });
  return Object.freeze(obj);
}

/**
 * True only for objects created by `op.*` / `upd.*`. A copy (`{ ...op.gt(1) }`) or a
 * look-alike from JSON is not trusted.
 */
export function isTrustedOperator(v: unknown): boolean {
  return (
    typeof v === "object" &&
    v !== null &&
    Object.prototype.hasOwnProperty.call(v, TRUSTED) &&
    (v as Record<symbol, unknown>)[TRUSTED] === true
  );
}

function defined<T>(name: string, v: T): T {
  if (v === undefined) {
    throw new CassqlValidationError(`${name}: value must not be undefined`);
  }
  return v;
}

function nonEmptyArray<T>(name: string, v: T[]): T[] {
  if (!Array.isArray(v) || v.length === 0) {
    throw new CassqlValidationError(`${name} requires a non-empty array, got ${describeInput(v)}`);
  }
  return Object.freeze([...v]) as T[];
}

type RangeBounds = { gt?: Primitive; gte?: Primitive; lt?: Primitive; lte?: Primitive };
const RANGE_KEYS: Record<string, string> = { gt: "$gt", gte: "$gte", lt: "$lt", lte: "$lte" };
type TokenOperator = "gt" | "gte" | "lt" | "lte" | "eq";
const TOKEN_OPS: Record<string, "$gt" | "$gte" | "$lt" | "$lte" | "$eq"> = {
  gt: "$gt",
  gte: "$gte",
  lt: "$lt",
  lte: "$lte",
  eq: "$eq",
};

/** Trusted condition operators, usable in `find` / `count` / `stream` / `update` / `delete` conditions and LWT `if`. */
export const op = Object.freeze({
  /** `col = ?` */
  eq: <T extends Primitive>(v: T) => trusted({ $eq: defined("op.eq", v) }),
  /** `col != ?` (Cassandra accepts it in LWT `IF`, not in SELECT `WHERE`) */
  ne: <T extends Primitive>(v: T) => trusted({ $ne: defined("op.ne", v) }),
  /** `col > ?` */
  gt: <T extends Primitive>(v: T) => trusted({ $gt: defined("op.gt", v) }),
  /** `col >= ?` */
  gte: <T extends Primitive>(v: T) => trusted({ $gte: defined("op.gte", v) }),
  /** `col < ?` */
  lt: <T extends Primitive>(v: T) => trusted({ $lt: defined("op.lt", v) }),
  /** `col <= ?` */
  lte: <T extends Primitive>(v: T) => trusted({ $lte: defined("op.lte", v) }),
  /** `col IN (?, ?, ...)` — the array is copied and frozen; its size is checked against `maxInListSize`. */
  in: <T extends Primitive>(values: T[]) => trusted({ $in: nonEmptyArray("op.in", values) }),
  /** `col CONTAINS ?` (list / set / map values) */
  contains: <T extends Primitive>(v: T) => trusted({ $contains: defined("op.contains", v) }),
  /** `col CONTAINS KEY ?` (map keys) */
  containsKey: <T extends Primitive>(k: T) => trusted({ $containsKey: defined("op.containsKey", k) }),
  /** Several bounds on one column: `op.range({ gte: 100, lte: 200 })` -> `col >= ? AND col <= ?` */
  range: (bounds: RangeBounds) => {
    if (!isPlainObject(bounds)) {
      throw new CassqlValidationError(`op.range requires an object like { gte, lte }, got ${describeInput(bounds)}`);
    }
    const out: Record<string, Primitive> = {};
    for (const [k, v] of Object.entries(bounds)) {
      const key = RANGE_KEYS[k];
      if (!key || !Object.prototype.hasOwnProperty.call(RANGE_KEYS, k)) {
        throw new CassqlValidationError(`op.range: unknown bound ${describeInput(k)} (use gt, gte, lt, lte)`);
      }
      out[key] = defined(`op.range.${k}`, v as Primitive);
    }
    if (Object.keys(out).length === 0) {
      throw new CassqlValidationError("op.range requires at least one bound");
    }
    return trusted(out) as Readonly<{ $gt?: Primitive; $gte?: Primitive; $lt?: Primitive; $lte?: Primitive }>;
  },
  /**
   * Value for the `$token` key: `{ $token: op.token(["id"], "gt", [lastId]) }` ->
   * `TOKEN(id) > TOKEN(?)`.
   */
  token: <T extends Primitive>(columns: string[], operator: TokenOperator, values: T[]) => {
    const mapped = Object.prototype.hasOwnProperty.call(TOKEN_OPS, operator) ? TOKEN_OPS[operator] : undefined;
    if (!mapped) {
      throw new CassqlValidationError(`op.token: unsupported operator ${describeInput(operator)} (use gt, gte, lt, lte, eq)`);
    }
    return trusted({
      columns: nonEmptyArray("op.token columns", columns),
      op: mapped,
      value: nonEmptyArray("op.token values", values) as Primitive[],
    });
  },
});

/** Trusted update operators, usable as `update` / `buildUpdate` field values. */
export const upd = Object.freeze({
  /** list: `col = col + ?` (a single element is wrapped into a list) */
  append: (v: unknown) => trusted({ $append: defined("upd.append", v) }),
  /** list: `col = ? + col` */
  prepend: (v: unknown) => trusted({ $prepend: defined("upd.prepend", v) }),
  /** set / map: `col = col + ?` (a single set element is wrapped into a set of one) */
  add: (v: unknown) => trusted({ $add: defined("upd.add", v) }),
  /** list / set / map: `col = col - ?` (a single element / map key is wrapped into a collection of one) */
  remove: (v: unknown) => trusted({ $remove: defined("upd.remove", v) }),
  /** counter: `col = col + ?` (negative to decrement) */
  inc: (n: number | bigint) => {
    if ((typeof n !== "number" && typeof n !== "bigint") || (typeof n === "number" && !Number.isFinite(n))) {
      throw new CassqlValidationError(`upd.inc requires a finite number or bigint, got ${describeInput(n)}`);
    }
    return trusted({ $inc: n });
  },
  /** map: `col[?] = ?` */
  mapSet: (key: unknown, value: unknown) => trusted({ $mapSet: { key: defined("upd.mapSet key", key), value } }),
  /** list: `col[?] = ?` */
  listSetIndex: (index: number, value: unknown) => {
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) {
      throw new CassqlValidationError(`upd.listSetIndex requires a non-negative integer index, got ${describeInput(index)}`);
    }
    return trusted({ $listSetIndex: { index, value } });
  },
  /** Write `v` literally even if it is an object with `$`-prefixed keys: `col = ?` */
  raw: (v: unknown) => trusted({ $raw: v }),
});
