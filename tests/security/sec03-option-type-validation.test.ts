/**
 * SEC-03 — Boolean / numeric options are checked for truthiness, not type.
 *
 * `allowFiltering: "false"` (a string, as produced by query-string parsing or a JSON body)
 * is truthy, so `ALLOW FILTERING` is appended — contradicting README claim 4 ("off by
 * default; set true only when you mean it"). The same applies to `distinct`, `ifExists`,
 * `ifNotExists` and `autoPage` (the latter turns on unbounded in-memory paging).
 * `fetchSize` is forwarded to the driver unchecked.
 *
 * Proposed fix (patch — the TypeScript types already require booleans/numbers):
 * `assertOptionalBoolean(name, v)` / `assertOptionalPositiveInt(name, v)` helpers that throw
 * `CassqlValidationError` for any non-boolean / non-positive-safe-integer value.
 *
 * Regression tests: they failed on cassql 1.0.0 and pass since 2.0.0.
 */
import { describe, it, expect } from "vitest";
import {
  Model,
  CassqlValidationError,
  buildSelectQuery,
  buildCountQuery,
  buildInsertQuery,
  buildUpdateQuery,
  buildDeleteQuery,
} from "../../src/index";
import { mockClient } from "./helpers";

describe("SEC-03 option type validation", () => {
  it('SEC-03a allowFiltering: "false" must not enable ALLOW FILTERING', () => {
    // today: "SELECT * FROM users WHERE email = ? ALLOW FILTERING"
    expect(() => buildSelectQuery("users", { email: "x" }, [], { allowFiltering: "false" as any })).toThrow(
      CassqlValidationError
    );
    expect(() => buildCountQuery("users", {}, { allowFiltering: 1 as any })).toThrow(CassqlValidationError);
  });

  it("SEC-03b distinct / ifExists / ifNotExists reject non-boolean values", () => {
    expect(() => buildSelectQuery("t", {}, [], { distinct: "no" as any })).toThrow(CassqlValidationError);
    expect(() => buildUpdateQuery("t", { a: 1 }, { id: 1 }, { ifExists: "false" as any })).toThrow(CassqlValidationError);
    expect(() => buildDeleteQuery("t", { id: 1 }, { ifExists: "false" as any })).toThrow(CassqlValidationError);
    expect(() => buildInsertQuery("t", { a: 1 }, { ifNotExists: "false" as any })).toThrow(CassqlValidationError);
  });

  it('SEC-03c autoPage: "false" must not start unbounded auto-paging', async () => {
    const client = mockClient();
    const m = new Model("t", client as any);
    await expect(m.find({}, [], { autoPage: "false" as any })).rejects.toBeInstanceOf(CassqlValidationError);
    await expect(m.raw("SELECT * FROM t", [], { autoPage: "0" as any })).rejects.toBeInstanceOf(CassqlValidationError);
    expect(client.execute).not.toHaveBeenCalled();
  });

  it("SEC-03d fetchSize must be a positive safe integer", async () => {
    const client = mockClient();
    const m = new Model("t", client as any);
    for (const fetchSize of ["100", -1, 0, 1.5, Number.NaN, Infinity]) {
      await expect(m.findPage({}, [], { fetchSize: fetchSize as any })).rejects.toBeInstanceOf(CassqlValidationError);
    }
    expect(client.execute).not.toHaveBeenCalled();
  });
});
