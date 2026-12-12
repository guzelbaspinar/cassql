import { CassqlValidationError } from "./errors";
import { describeInput } from "./validate";

/**
 * Cassandra unquoted identifiers: a letter followed by letters, digits or underscores
 * (CQL grammar: `IDENT: LETTER (LETTER | DIGIT | '_')*`, so a leading digit or underscore is invalid).
 * We are intentionally strict (stricter than CQL itself allows) because every identifier
 * that reaches this module may originate from caller-supplied strings (column names,
 * table names, keyspace names, orderBy columns, insert/update field names, etc.).
 *
 * We never build a query by concatenating a raw, unvalidated string into CQL text.
 * Every identifier must pass through `assertValidIdentifier` (or `quoteIdentifier`,
 * which calls it) before being interpolated into a query string. Values, in contrast,
 * are NEVER interpolated: they always travel as bind parameters (`?`) executed with
 * `{ prepare: true }`.
 */
const UNQUOTED_IDENTIFIER = /^[a-zA-Z][a-zA-Z0-9_]*$/;

// CQL reserved keywords: these can never be used as unquoted identifiers. This is the
// union of the reserved list in the Cassandra docs (Appendix A) and what the supported
// servers actually reject as a column name (verified live: Cassandra 4.1 / 5.0 and
// ScyllaDB 2026.4 — Scylla additionally reserves DEFAULT, CAST, ANN, CONCURRENCY and
// SCYLLA_TIMEUUID_LIST_INDEX), so a query cassql
// accepts can never trip over a keyword on any of them. Non-reserved keywords (KEY, TTL, TIMESTAMP, VALUES, EXISTS, FILTERING,
// COUNTER, ...) are valid column names and are intentionally NOT listed.
const RESERVED_KEYWORDS = new Set([
  "add", "allow", "alter", "and", "ann", "apply", "asc", "authorize", "batch", "begin", "by",
  "cast", "columnfamily", "concurrency", "create", "default", "delete", "desc", "describe", "drop", "entries", "execute",
  "from", "full", "grant", "if", "in", "index", "infinity", "insert", "into", "is",
  "keyspace", "limit", "materialized", "mbean", "mbeans", "modify", "nan", "norecursive",
  "not", "null", "of", "on", "or", "order", "primary", "rename", "replace", "revoke",
  "schema", "scylla_timeuuid_list_index", "select", "set", "table", "to", "token", "truncate", "unlogged", "unset",
  "update", "use", "using", "view", "where", "with",
]);

export function assertValidIdentifier(name: unknown, context: string): string {
  if (typeof name !== "string" || name.length === 0) {
    throw new CassqlValidationError(`${context}: identifier must be a non-empty string, got ${describeInput(name)}`);
  }
  if (name.length > 128) {
    throw new CassqlValidationError(`${context}: identifier ${describeInput(name)} exceeds Cassandra's 128 character limit`);
  }
  if (!UNQUOTED_IDENTIFIER.test(name)) {
    throw new CassqlValidationError(
      `${context}: ${describeInput(name)} is not a valid identifier. It must start with a letter, followed by letters, digits or underscores. ` +
        `Quoted/mixed-case identifiers are not supported for security reasons.`
    );
  }
  if (RESERVED_KEYWORDS.has(name.toLowerCase())) {
    throw new CassqlValidationError(`${context}: ${describeInput(name)} is a reserved CQL keyword and cannot be used as an identifier here`);
  }
  return name;
}

/**
 * Validates a "table" reference that may optionally be keyspace-qualified
 * (e.g. "my_keyspace.my_table"). Each segment is validated independently.
 */
export function assertValidTableRef(table: unknown, context = "table"): string {
  if (typeof table !== "string" || table.length === 0) {
    throw new CassqlValidationError(`${context}: table name must be a non-empty string`);
  }
  const parts = table.split(".");
  if (parts.length > 2) {
    throw new CassqlValidationError(`${context}: ${describeInput(table)} is not a valid "table" or "keyspace.table" reference`);
  }
  parts.forEach((part, i) => assertValidIdentifier(part, i === 0 && parts.length === 2 ? `${context} (keyspace)` : `${context} (table)`));
  return parts.join(".");
}

/** Validates and returns a column name, safe to interpolate into CQL text. */
export function column(name: unknown, context = "column"): string {
  return assertValidIdentifier(name, context);
}
