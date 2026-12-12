/**
 * SEC-12 — UPDATE / DELETE with empty conditions are built without a WHERE clause.
 *
 * `buildUpdateQuery(t, f, {})` -> `UPDATE t SET a = ?` and `buildDeleteQuery(t, {})` ->
 * `DELETE FROM t`. Cassandra rejects both server-side today (partition key required), so
 * there is no data loss; this is defence in depth: an app passing `req.body.filter` that is
 * `{}` relies entirely on the server, and Scylla/Cassandra grammar changes (or a table whose
 * only key is satisfiable another way) would turn it into a mass mutation.
 *
 * Proposed fix (patch): require at least one condition clause for UPDATE and DELETE
 * (`$token` alone should also be refused for DELETE/UPDATE).
 *
 * Regression tests: they failed on cassql 1.0.0 and pass since 2.0.0.
 */
import { describe, it, expect } from "vitest";
import { CassqlValidationError, buildUpdateQuery, buildDeleteQuery } from "../../src/index";
import { attacker } from "./helpers";

describe("SEC-12 empty conditions on mutations", () => {
  it("SEC-12a update with {} conditions is rejected client-side", () => {
    expect(() => buildUpdateQuery("t", { a: 1 }, attacker("{}"))).toThrow(CassqlValidationError);
  });

  it("SEC-12b delete with {} conditions is rejected client-side", () => {
    expect(() => buildDeleteQuery("t", attacker("{}"))).toThrow(CassqlValidationError);
  });

  it("SEC-12c delete/update constrained only by $token are rejected", () => {
    const tokenOnly = { $token: { columns: ["id"], op: "$gt" as const, value: [0] } };
    expect(() => buildDeleteQuery("t", tokenOnly, { strict: false })).toThrow(/at least one column condition/);
    expect(() => buildUpdateQuery("t", { a: 1 }, tokenOnly, { strict: false })).toThrow(/at least one column condition/);
  });
});
