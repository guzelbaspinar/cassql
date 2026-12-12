import { assertValidTableRef, column } from "../util/identifiers";
import { buildWhereClause, ConditionOptions, Conditions } from "../util/conditions";
import { buildOrderByClause, OrderBy } from "../util/orderBy";
import { CassqlValidationError } from "../util/errors";
import { optBool, optPositiveInt, ownProps } from "../util/validate";

export interface SelectOptions extends ConditionOptions {
  orderBy?: OrderBy;
  /** Positive integer (1..2147483647). Sent as a bind parameter (`LIMIT ?`). */
  limit?: number;
  /** LIMIT applied per partition (CQL: `PER PARTITION LIMIT ?`). Positive integer. */
  perPartitionLimit?: number;
  distinct?: boolean;
  /**
   * Explicitly opt in to `ALLOW FILTERING`. Off by default: queries that would
   * require it fail server-side rather than silently degrading performance, unless
   * the caller deliberately acknowledges the cost. Must be a real boolean.
   */
  allowFiltering?: boolean;
  /** Paging state for manual pagination: the hex string returned as `findPage().pageState`, or a Buffer. */
  pageState?: string | Buffer;
  fetchSize?: number;
}

export interface BuiltQuery {
  query: string;
  params: unknown[];
}

export function buildSelectQuery(
  table: string,
  conditions: Conditions,
  attributes: string[],
  options: SelectOptions = {}
): BuiltQuery {
  assertValidTableRef(table);
  if (!Array.isArray(attributes)) {
    throw new CassqlValidationError("attributes must be an array of column names");
  }
  const o = ownProps(options);
  const limit = optPositiveInt("limit", o.limit);
  const perPartitionLimit = optPositiveInt("perPartitionLimit", o.perPartitionLimit);
  const distinct = optBool("distinct", o.distinct) ? "DISTINCT " : "";
  const allowFiltering = optBool("allowFiltering", o.allowFiltering) ? " ALLOW FILTERING" : "";

  const params: unknown[] = [];
  const selectClause = attributes.length > 0 ? attributes.map((a) => column(a, "select attribute")).join(", ") : "*";
  const where = buildWhereClause(conditions, params, { strict: o.strict, maxInListSize: o.maxInListSize });
  const orderBy = buildOrderByClause(o.orderBy);

  // Bound (not interpolated) so every limit value shares one prepared statement.
  let limits = "";
  if (perPartitionLimit !== undefined) {
    limits += " PER PARTITION LIMIT ?";
    params.push(perPartitionLimit);
  }
  if (limit !== undefined) {
    limits += " LIMIT ?";
    params.push(limit);
  }

  // CQL grammar order: WHERE, GROUP BY, ORDER BY, PER PARTITION LIMIT, LIMIT, ALLOW FILTERING
  const query = `SELECT ${distinct}${selectClause} FROM ${table}${where}${orderBy}${limits}${allowFiltering}`;
  return { query, params };
}

export function buildCountQuery(
  table: string,
  conditions: Conditions,
  options: Pick<SelectOptions, "allowFiltering" | "strict" | "maxInListSize"> = {}
): BuiltQuery {
  assertValidTableRef(table);
  const o = ownProps(options);
  const allowFiltering = optBool("allowFiltering", o.allowFiltering) ? " ALLOW FILTERING" : "";
  const params: unknown[] = [];
  const where = buildWhereClause(conditions, params, { strict: o.strict, maxInListSize: o.maxInListSize });
  return { query: `SELECT COUNT(*) FROM ${table}${where}${allowFiltering}`, params };
}
