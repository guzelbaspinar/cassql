/**
 * SEC-04 — `USING TIMESTAMP` accepts NaN, ±Infinity, negative and fractional numbers.
 *
 * `using.timestamp` (insert/update/batch) and `delete({timestamp})` only check
 * `typeof === "number" | "bigint"`. cassandra-driver then encodes a JS number with
 * `Long.fromNumber`: NaN -> 0, Infinity -> 9223372036854775807, 1.5 -> 1.
 *   - NaN    => write at timestamp 0: silently shadowed by any existing data (lost write),
 *               or a delete that removes nothing.
 *   - Infinity (JSON `1e400` parses to Infinity) => write at Long.MAX: the cell can
 *               never be overwritten or deleted with normal timestamps.
 * Numbers above Number.MAX_SAFE_INTEGER also silently lose precision.
 *
 * Proposed fix (patch): accept only `Number.isSafeInteger(n) && n >= 0` or `bigint >= 0n`.
 *
 * Regression tests: they failed on cassql 1.0.0 and pass since 2.0.0.
 */
import { describe, it, expect } from "vitest";
import {
  CassqlValidationError,
  buildInsertQuery,
  buildUpdateQuery,
  buildDeleteQuery,
  buildBatchQuery,
} from "../../src/index";

const BAD = [Number.NaN, Infinity, -Infinity, JSON.parse("1e400"), -1, 1.5, 2 ** 60, -1n];

describe("SEC-04 USING TIMESTAMP validation", () => {
  it.each(BAD.map((v) => [String(v), v]))("SEC-04a insert using.timestamp=%s is rejected", (_l, ts) => {
    expect(() => buildInsertQuery("t", { a: 1 }, { using: { timestamp: ts as any } })).toThrow(CassqlValidationError);
  });

  it.each(BAD.map((v) => [String(v), v]))("SEC-04b update using.timestamp=%s is rejected", (_l, ts) => {
    expect(() => buildUpdateQuery("t", { a: 1 }, { id: 1 }, { using: { timestamp: ts as any } })).toThrow(
      CassqlValidationError
    );
  });

  it.each(BAD.map((v) => [String(v), v]))("SEC-04c delete timestamp=%s is rejected", (_l, ts) => {
    expect(() => buildDeleteQuery("t", { id: 1 }, { timestamp: ts as any })).toThrow(CassqlValidationError);
  });

  it.each(BAD.map((v) => [String(v), v]))("SEC-04d batch using.timestamp=%s is rejected", (_l, ts) => {
    expect(() =>
      buildBatchQuery([{ query: "INSERT INTO t (a) VALUES (?)", params: [1] }], { using: { timestamp: ts as any } })
    ).toThrow(CassqlValidationError);
  });

  it("SEC-04e (guard — passes today) valid timestamps keep working", () => {
    expect(buildInsertQuery("t", { a: 1 }, { using: { timestamp: 1_700_000_000_000_000n } }).params).toEqual([
      1,
      1_700_000_000_000_000n,
    ]);
    expect(buildDeleteQuery("t", { id: 1 }, { timestamp: 0 }).params).toEqual([0, 1]);
  });
});
