import { column } from "./identifiers";
import { CassqlValidationError } from "./errors";
import { describeInput } from "./validate";

export interface OrderByClause {
  column: string;
  order: "asc" | "desc";
}

export type OrderBy = OrderByClause | OrderByClause[] | { column: string[]; order: "asc" | "desc" };

function isMultiColumnShape(orderBy: OrderBy): orderBy is { column: string[]; order: "asc" | "desc" } {
  return !Array.isArray(orderBy) && Array.isArray((orderBy as { column: unknown }).column);
}

export function buildOrderByClause(orderBy?: OrderBy): string {
  if (!orderBy) return "";

  let clauses: OrderByClause[];
  if (Array.isArray(orderBy)) {
    clauses = orderBy;
  } else if (isMultiColumnShape(orderBy)) {
    if (orderBy.column.length === 0) {
      throw new CassqlValidationError("orderBy.column must not be an empty array");
    }
    clauses = orderBy.column.map((col) => ({ column: col, order: orderBy.order }));
  } else {
    clauses = [orderBy];
  }

  if (clauses.length === 0) return "";

  for (const c of clauses) {
    if (!c || !c.column || !c.order) {
      throw new CassqlValidationError(`orderBy entries must have both "column" and "order", got ${describeInput(c)}`);
    }
    if (c.order !== "asc" && c.order !== "desc") {
      throw new CassqlValidationError(`orderBy.order must be "asc" or "desc", got ${describeInput(c.order)}`);
    }
  }

  return ` ORDER BY ${clauses.map((c) => `${column(c.column, "orderBy column")} ${c.order}`).join(", ")}`;
}
