import { column } from "./identifiers";
import { CassqlUnsupportedError, CassqlValidationError } from "./errors";
import { isPlainObject, optBoolDefault, optPositiveInt } from "./validate";
import { isTrustedOperator } from "./op";

// Default upper bound for `$in` / `$token.value` array sizes. Cassandra itself discourages
// large IN lists: a single 2000-key IN on a partition key can already time out a
// coordinator, so applications exposing `$in` to clients should lower this via
// `maxInListSize` (e.g. 100).
export const DEFAULT_MAX_IN_LIST_SIZE = 2000;

/** Options shared by every builder that accepts conditions. */
export interface ConditionOptions {
  /**
   * Strict mode, **on by default**. Plain operator objects (`{ $gt: ... }`, `{ $in: [...] }`, ...),
   * update operators and a plain `$token` value are rejected with `CassqlValidationError`, so an
   * object coming from request JSON can never change `col = ?` into another predicate.
   * Operators built with the `op.*` / `upd.*` helpers are trusted and always accepted.
   * `strict: false` (per call or on the Model) restores the 1.x behaviour for plain objects.
   */
  strict?: boolean;
  /** Maximum number of values accepted by `$in` / `$token.value`. Default: 2000. */
  maxInListSize?: number;
}

const hasOwn = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

import type { types } from "cassandra-driver";

export type Primitive =
  | string
  | number
  | boolean
  | Date
  | Buffer
  | bigint
  | null
  | types.LocalDate
  | types.LocalTime
  | types.Uuid
  | types.TimeUuid
  | types.InetAddress
  | types.Long
  | types.BigDecimal
  | types.Integer
  | types.Tuple
  /** Frozen collection values (equality on a `frozen<list|set|map>` column). */
  | readonly Primitive[]
  | ReadonlySet<Primitive>
  | ReadonlyMap<Primitive, Primitive>;

export type ConditionValue =
  | Primitive
  | {
      $eq?: Primitive;
      $ne?: Primitive;
      $gt?: Primitive;
      $lt?: Primitive;
      $gte?: Primitive;
      $lte?: Primitive;
      $in?: Primitive[];
      /** CONTAINS — for collection (list/set/map) columns. */
      $contains?: Primitive;
      /** CONTAINS KEY — for map columns. */
      $containsKey?: Primitive;
    };

/** TOKEN(partition_key...) comparison, used for manual paging over a full table scan. Build it with `op.token(...)`. */
export interface TokenCondition {
  columns: readonly string[];
  op: "$gt" | "$gte" | "$lt" | "$lte" | "$eq";
  value: readonly Primitive[];
}

/**
 * Column conditions plus the optional `$token` key. (The index signature also admits
 * `TokenCondition` so that `{ $token: op.token(...) }` type-checks; a token condition on any
 * other key is rejected at runtime as an unknown operator.)
 */
export type Conditions = {
  [column: string]: ConditionValue | TokenCondition | undefined;
  $token?: TokenCondition;
};

// Object.create(null) has no prototype chain, so a lookup like
// `SIMPLE_OPERATORS[op]` can never accidentally resolve to an inherited
// `Object.prototype` member (`toString`, `constructor`, `valueOf`, etc.) when
// `op` happens to collide with one of those names. A plain `{}` literal would
// let such lookups silently return a truthy function instead of `undefined`,
// bypassing the "unknown operator throws" guarantee below.
const SIMPLE_OPERATORS: Record<string, string> = Object.create(null);
Object.assign(SIMPLE_OPERATORS, {
  $eq: "=",
  $ne: "!=",
  $gt: ">",
  $lt: "<",
  $gte: ">=",
  $lte: "<=",
  $contains: "CONTAINS",
  $containsKey: "CONTAINS KEY",
});

/**
 * A plain (Object.prototype / null-prototype) object is treated as an operator object. Driver value types
 * (LocalDate, Uuid, Long, InetAddress, ...) and arrays are class instances and are
 * bound as plain values.
 */
function isOperatorObject(v: unknown): boolean {
  return isPlainObject(v);
}

/**
 * Builds a list of CQL predicate fragments (e.g. `["price > ?", "symbol = ?"]`) from a
 * mongo-like conditions object, pushing bound values into `params` in the same order the
 * fragments are emitted. No user-controlled value is ever concatenated into the returned
 * strings — only validated column names and fixed operator keywords are.
 */
export function buildConditionClauses(conditions: Conditions, params: unknown[], opts: ConditionOptions = {}): string[] {
  if (conditions === null || typeof conditions !== "object" || Array.isArray(conditions)) {
    throw new CassqlValidationError("Conditions must be a plain object");
  }
  if (hasOwn(conditions, "$or")) {
    throw new CassqlUnsupportedError("$or is not supported: Cassandra CQL has no OR operator across partitions/conditions");
  }
  const strict = optBoolDefault("strict", opts.strict, true);
  const maxIn = optPositiveInt("maxInListSize", opts.maxInListSize) ?? DEFAULT_MAX_IN_LIST_SIZE;
  if (strict && conditions.$token !== undefined && hasOwn(conditions, "$token") && !isTrustedOperator(conditions.$token)) {
    throw new CassqlValidationError("$token is not allowed in strict mode; use { $token: op.token(columns, op, values) }");
  }

  const clauses: string[] = [];

  for (const [field, condition] of Object.entries(conditions)) {
    if (field === "$token") continue; // handled separately below
    const col = column(field, "condition column");
    if (condition === undefined) {
      // Never skip it: dropping the clause would silently widen the query.
      throw new CassqlValidationError(`Condition value for "${field}" is undefined; pass a value or remove the key`);
    }

    if (isOperatorObject(condition)) {
      if (strict && !isTrustedOperator(condition)) {
        throw new CassqlValidationError(
          `Plain operator objects are not allowed in strict mode (column "${field}"); pass a plain value for equality or build the operator with op.* (e.g. op.gt(1))`
        );
      }
      const entries = Object.entries(condition as Record<string, unknown>);
      if (entries.length === 0) {
        throw new CassqlValidationError(`Condition object for "${field}" must have at least one operator`);
      }
      for (const [op, value] of entries) {
        if (op === "$in") {
          if (!Array.isArray(value) || value.length === 0) {
            throw new CassqlValidationError(`$in operator on "${field}" requires a non-empty array of values`);
          }
          if (value.length > maxIn) {
            throw new CassqlValidationError(
              `$in operator on "${field}" exceeds the maximum of ${maxIn} values (got ${value.length})`
            );
          }
          if (value.some((v) => v === undefined)) {
            throw new CassqlValidationError(`$in operator on "${field}" must not contain undefined values`);
          }
          clauses.push(`${col} IN (${value.map(() => "?").join(", ")})`);
          for (const v of value) params.push(v);
          continue;
        }
        const cql = SIMPLE_OPERATORS[op];
        if (!cql) {
          throw new CassqlUnsupportedError(`Unsupported operator "${op}" on column "${field}"`);
        }
        if (value === undefined) {
          throw new CassqlValidationError(`${op} operator on "${field}" requires a value, got undefined`);
        }
        clauses.push(`${col} ${cql} ?`);
        params.push(value);
      }
    } else {
      clauses.push(`${col} = ?`);
      params.push(condition);
    }
  }

  const token = hasOwn(conditions, "$token") ? conditions.$token : undefined;
  if (token) {
    if (!Array.isArray(token.columns) || token.columns.length === 0) {
      throw new CassqlValidationError("$token.columns must be a non-empty array");
    }
    if (!Array.isArray(token.value) || token.value.length !== token.columns.length) {
      throw new CassqlValidationError("$token.value must be an array matching $token.columns in length");
    }
    if (token.value.length > maxIn) {
      throw new CassqlValidationError(`$token.value exceeds the maximum of ${maxIn} values`);
    }
    if (token.value.some((v) => v === undefined)) {
      throw new CassqlValidationError("$token.value must not contain undefined values");
    }
    const cql = SIMPLE_OPERATORS[token.op];
    if (!cql) {
      throw new CassqlUnsupportedError(`Unsupported $token operator "${token.op}"`);
    }
    const cols = token.columns.map((c) => column(c, "$token column")).join(", ");
    clauses.push(`TOKEN(${cols}) ${cql} TOKEN(${token.value.map(() => "?").join(", ")})`);
    for (const v of token.value) params.push(v);
  }

  return clauses;
}

export function buildWhereClause(conditions: Conditions, params: unknown[], opts: ConditionOptions = {}): string {
  const clauses = buildConditionClauses(conditions, params, opts);
  return clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
}

/**
 * UPDATE / DELETE must be restricted by at least one real column condition. Cassandra
 * rejects a missing WHERE (and TOKEN() in DELETE) today; checking client-side means an
 * empty filter object from request JSON can never become a mass mutation.
 */
export function assertHasColumnCondition(conditions: Conditions, statement: string): void {
  if (!Object.keys(conditions).some((k) => k !== "$token")) {
    throw new CassqlValidationError(`${statement} requires at least one column condition (a WHERE on the primary key)`);
  }
}
