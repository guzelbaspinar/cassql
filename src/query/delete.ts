import { assertValidTableRef, column } from "../util/identifiers";
import {
  assertHasColumnCondition,
  buildWhereClause,
  buildConditionClauses,
  ConditionOptions,
  Conditions,
} from "../util/conditions";
import { CassqlUnsupportedError, CassqlValidationError } from "../util/errors";
import { assertTimestamp, describeInput, isPlainObject, optBool, optBoolDefault, ownProps } from "../util/validate";
import { BuiltQuery } from "./select";

export type DeleteSelector =
  | string
  /** Delete a single map key or list index: `col[key]`. */
  | { column: string; key: unknown };

export interface DeleteOptions extends ConditionOptions {
  /** Explicit write timestamp in microseconds since epoch (DELETE only supports TIMESTAMP, not TTL). */
  timestamp?: number | bigint;
  ifExists?: boolean;
  if?: Conditions;
  /** Specific columns (or collection elements) to delete instead of the whole row. */
  columns?: DeleteSelector[];
}

export function buildDeleteQuery(table: string, conditions: Conditions, options: DeleteOptions = {}): BuiltQuery {
  assertValidTableRef(table);
  const o = ownProps(options);
  const ifExists = optBool("ifExists", o.ifExists);
  const condOpts: ConditionOptions = { strict: optBoolDefault("strict", o.strict, true), maxInListSize: o.maxInListSize };
  if (ifExists && o.if) {
    throw new CassqlUnsupportedError("Use either options.ifExists or options.if, not both");
  }
  if (o.columns !== undefined && !Array.isArray(o.columns)) {
    throw new CassqlValidationError(`delete columns must be an array, got ${describeInput(o.columns)}`);
  }

  const params: unknown[] = [];

  let selectClause = "";
  if (o.columns && o.columns.length > 0) {
    const parts = o.columns.map((sel) => {
      if (typeof sel === "string") {
        return column(sel, "delete column");
      }
      if (!isPlainObject(sel) || sel.key === undefined) {
        throw new CassqlValidationError(
          `delete column selector must be a column name or { column, key }, got ${describeInput(sel)}`
        );
      }
      const col = column(sel.column, "delete column");
      params.push(sel.key);
      return `${col}[?]`;
    });
    selectClause = ` ${parts.join(", ")}`;
  }

  let usingClause = "";
  if (o.timestamp !== undefined) {
    params.push(assertTimestamp("timestamp", o.timestamp));
    usingClause = " USING TIMESTAMP ?";
  }

  const where = buildWhereClause(conditions, params, condOpts);
  assertHasColumnCondition(conditions, "DELETE");

  let ifClause = "";
  if (ifExists) {
    ifClause = " IF EXISTS";
  } else if (o.if) {
    const ifParams: unknown[] = [];
    const clauses = buildConditionClauses(o.if, ifParams, condOpts);
    if (clauses.length > 0) {
      ifClause = ` IF ${clauses.join(" AND ")}`;
      params.push(...ifParams);
    }
  }

  const query = `DELETE${selectClause} FROM ${table}${usingClause}${where}${ifClause}`;
  return { query, params };
}
