/**
 * SEC-05 — LIMIT / PER PARTITION LIMIT are interpolated into the query text.
 *
 * select.ts builds ` LIMIT ${options.limit}` after `Number.isInteger(n) && n >= 0`.
 * Not an injection (only digits / "1e+21" can appear), but:
 *   - it contradicts README claim 1 ("values are never embedded in query text"),
 *   - every distinct limit value is a distinct prepared statement (driver cache
 *     `maxPrepared: 500`, plus the server-side prepared-statement cache) — a
 *     user-controlled `?limit=` can churn both caches,
 *   - `1e21` passes Number.isInteger and yields `LIMIT 1e+21`; `0` yields `LIMIT 0`
 *     (Cassandra requires a strictly positive limit).
 * CQL supports bind markers for both: `PER PARTITION LIMIT ?` and `LIMIT ?`.
 *
 * Proposed fix (patch, but note it changes generated text — existing test/ assertions
 * on "LIMIT 1" must be updated): bind both, require a positive safe int32
 * (1..2147483647).
 *
 * Regression tests: they failed on cassql 1.0.0 and pass since 2.0.0.
 */
import { describe, it, expect } from "vitest";
import { Model, CassqlValidationError, buildSelectQuery } from "../../src/index";
import { mockClient } from "./helpers";

describe("SEC-05 LIMIT binding", () => {
  it("SEC-05a LIMIT and PER PARTITION LIMIT are bound, in grammar order, after WHERE params", () => {
    expect(buildSelectQuery("t", { pk: "a" }, ["v"], { perPartitionLimit: 3, limit: 50 })).toEqual({
      query: "SELECT v FROM t WHERE pk = ? PER PARTITION LIMIT ? LIMIT ?",
      params: ["a", 3, 50],
    });
  });

  it("SEC-05b different limits share one statement text (one prepared statement)", () => {
    const q = new Set([1, 2, 3, 999].map((limit) => buildSelectQuery("t", {}, [], { limit }).query));
    expect(q.size).toBe(1);
  });

  it("SEC-05c out-of-range limits are rejected", () => {
    for (const limit of [0, 1e21, 2 ** 31, 2 ** 53]) {
      expect(() => buildSelectQuery("t", {}, [], { limit })).toThrow(CassqlValidationError);
      expect(() => buildSelectQuery("t", {}, [], { perPartitionLimit: limit })).toThrow(CassqlValidationError);
    }
  });

  it("SEC-05d findOne binds its LIMIT 1 too", async () => {
    const client = mockClient();
    await new Model("t", client as any).findOne({ id: 7 });
    const [query, params] = client.execute.mock.calls[0]!;
    expect(query).toBe("SELECT * FROM t WHERE id = ? LIMIT ?");
    expect(params).toEqual([7, 1]);
  });
});
