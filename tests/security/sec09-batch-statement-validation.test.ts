/**
 * SEC-09 — Batch statements are not validated.
 *
 * `buildBatchQuery` / `Model.buildBatch` / `Model.batchExecute` accept any
 * `{ query, params }` object: `query` is concatenated verbatim (`  ${s.query.trim()};`) and
 * `params` is spread without an array check. A statement whose `query` comes from
 * anywhere other than cassql's builders (cache, queue, request) can smuggle arbitrary CQL
 * (`...; DROP TABLE x`), a SELECT, or a string `params` that is spread into characters.
 * Malformed entries crash with a TypeError instead of CassqlValidationError.
 *
 * Proposed fix (patch for shape checks; the `;` / statement-kind check is stricter but only
 * rejects input Cassandra would reject anyway): require `typeof query === "string"`,
 * `Array.isArray(params)`, query starting with INSERT|UPDATE|DELETE and containing no `;`.
 * (Longer term: brand builder-produced statements with a non-enumerable symbol.)
 *
 * Regression tests: they failed on cassql 1.0.0 and pass since 2.0.0.
 */
import { describe, it, expect } from "vitest";
import { Model, CassqlValidationError, buildBatchQuery } from "../../src/index";
import { mockClient } from "./helpers";

describe("SEC-09 batch statement validation", () => {
  it("SEC-09a statement smuggling extra CQL after ';' is rejected", () => {
    expect(() =>
      buildBatchQuery([{ query: "INSERT INTO t (a) VALUES (?); DROP TABLE users", params: [1] }])
    ).toThrow(CassqlValidationError);
  });

  it("SEC-09b non-mutation statements (SELECT) are rejected", () => {
    expect(() => Model.buildBatch([{ query: "SELECT * FROM users", params: [] }])).toThrow(CassqlValidationError);
  });

  it("SEC-09c malformed statements throw CassqlValidationError, not TypeError / char spreading", () => {
    expect(() => buildBatchQuery([null as any])).toThrow(CassqlValidationError);
    expect(() => buildBatchQuery([{ query: "INSERT INTO t (a) VALUES (?)", params: "ab" as any }])).toThrow(
      CassqlValidationError
    );
    expect(() => buildBatchQuery([{ query: 42 as any, params: [] }])).toThrow(CassqlValidationError);
  });

  it("SEC-09d batchExecute applies the same validation before reaching the driver", async () => {
    const client = mockClient();
    await expect(
      Model.batchExecute(client as any, [{ query: "INSERT INTO t (a) VALUES (?)", params: "ab" as any }])
    ).rejects.toBeInstanceOf(CassqlValidationError);
    await expect(
      Model.batchExecute(client as any, [{ query: "UPDATE t SET a = ?; DROP TABLE users", params: [1] }])
    ).rejects.toBeInstanceOf(CassqlValidationError);
    expect(client.batch).not.toHaveBeenCalled();
  });
});
