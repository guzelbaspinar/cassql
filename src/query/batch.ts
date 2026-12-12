import { buildUsingClause, UsingOptions } from "../util/using";
import { CassqlValidationError } from "../util/errors";
import { describeInput, ownProps } from "../util/validate";
import { BuiltQuery } from "./select";

export interface BatchOptions {
  /** LOGGED (default, atomic across partitions) vs UNLOGGED (no atomicity guarantee, better perf) vs COUNTER. */
  type?: "logged" | "unlogged" | "counter";
  using?: Pick<UsingOptions, "timestamp">;
}

const KIND_KEYWORD: Record<NonNullable<BatchOptions["type"]>, string> = {
  logged: "",
  unlogged: "UNLOGGED ",
  counter: "COUNTER ",
};
const BATCH_TYPES = new Set(Object.keys(KIND_KEYWORD));

/**
 * Validates `options.type`. An unknown value (e.g. "LOGGED") must never silently fall back
 * to a different batch kind — that would drop cross-partition atomicity without an error.
 */
export function assertBatchType(type: unknown): BatchOptions["type"] {
  if (type !== undefined && (typeof type !== "string" || !BATCH_TYPES.has(type))) {
    throw new CassqlValidationError(`batch type must be "logged", "unlogged" or "counter", got ${describeInput(type)}`);
  }
  return type as BatchOptions["type"];
}

/** CQL BATCH accepts `USING TIMESTAMP` only; a TTL must be set on each statement. */
export function assertBatchUsing(using: unknown): void {
  if (using !== undefined && using !== null && typeof using === "object" && (using as { ttl?: unknown }).ttl !== undefined) {
    throw new CassqlValidationError("BATCH supports USING TIMESTAMP only; set using.ttl on each statement instead");
  }
}

const DML = /^(INSERT|UPDATE|DELETE)\s/i;

/**
 * Validates statements before they are combined or sent: each must be `{ query: string,
 * params: unknown[] }`, hold a single INSERT / UPDATE / DELETE, and contain no `;` (one
 * trailing `;` is tolerated and stripped). Returns the normalized query strings.
 */
export function assertBatchStatements(statements: unknown): string[] {
  if (!Array.isArray(statements) || statements.length === 0) {
    throw new CassqlValidationError("batch requires a non-empty array of statements");
  }
  return statements.map((s: unknown, i) => {
    if (s === null || typeof s !== "object") {
      throw new CassqlValidationError(`batch statement #${i} must be an object { query, params }`);
    }
    const { query, params } = s as { query: unknown; params: unknown };
    if (typeof query !== "string" || !Array.isArray(params)) {
      throw new CassqlValidationError(`batch statement #${i} must have a string query and an array of params`);
    }
    const q = query.trim().replace(/;$/, "").trim();
    if (!DML.test(q) || q.includes(";")) {
      throw new CassqlValidationError(
        `batch statement #${i} must be a single INSERT, UPDATE or DELETE statement, got ${describeInput(query)}`
      );
    }
    return q;
  });
}

/**
 * Combines multiple already-built statements (e.g. from `buildInsertQuery`,
 * `buildUpdateQuery`, `buildDeleteQuery`) into a single `BEGIN BATCH ... APPLY BATCH;`
 * statement, suitable for passing to the driver's `client.batch()` as a
 * "simple statements with own params" batch, or executed as one combined query string.
 */
export function buildBatchQuery(statements: BuiltQuery[], options: BatchOptions = {}): BuiltQuery {
  const queries = assertBatchStatements(statements);
  const o = ownProps(options);
  const type = assertBatchType(o.type);

  const params: unknown[] = [];
  const kindKeyword = KIND_KEYWORD[type ?? "logged"];
  assertBatchUsing(o.using);
  const using = buildUsingClause(o.using, params);

  const body = statements
    .map((s, i) => {
      for (const p of s.params) params.push(p);
      return `  ${queries[i]};`;
    })
    .join("\n");

  const query = `BEGIN ${kindKeyword}BATCH${using}\n${body}\nAPPLY BATCH`;
  return { query, params };
}
