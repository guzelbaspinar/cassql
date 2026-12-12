import { CassqlValidationError } from "./errors";
import { assertTimestamp, ownProps } from "./validate";

export interface UsingOptions {
  /** Time-to-live in seconds for the written data. */
  ttl?: number;
  /** Explicit write timestamp in microseconds since epoch (non-negative safe integer or bigint). */
  timestamp?: number | bigint;
}

/**
 * Builds a `USING TTL ? AND TIMESTAMP ?` fragment. Values are always bound as
 * parameters, never interpolated as literals, even though CQL would technically
 * accept literal integers here.
 */
export function buildUsingClause(usingOpts: UsingOptions | undefined, params: unknown[]): string {
  if (usingOpts === undefined) return "";
  const using = ownProps(usingOpts);
  const parts: string[] = [];

  if (using.ttl !== undefined) {
    if (typeof using.ttl !== "number" || !Number.isInteger(using.ttl) || using.ttl < 0) {
      throw new CassqlValidationError("using.ttl must be a non-negative integer (seconds)");
    }
    parts.push("TTL ?");
    params.push(using.ttl);
  }

  if (using.timestamp !== undefined) {
    parts.push("TIMESTAMP ?");
    params.push(assertTimestamp("using.timestamp", using.timestamp));
  }

  return parts.length > 0 ? ` USING ${parts.join(" AND ")}` : "";
}
