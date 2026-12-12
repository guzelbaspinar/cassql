/**
 * SEC-13 — Malformed input escapes as TypeError, and raw input is reflected in messages.
 *
 *  - `assertValidIdentifier` / `buildOrderByClause` build messages with JSON.stringify(input):
 *    a bigint or a circular object makes JSON.stringify itself throw a TypeError, so callers
 *    that map CassqlValidationError -> HTTP 400 get a 500 instead.
 *  - `$mapSet: null` crashes on destructuring; `$mapSet: "x"` binds `undefined` key/value.
 *  - `delete({columns: [null]})` crashes with TypeError.
 *  - The rejected identifier is echoed verbatim (control characters, newlines, up to any
 *    length before the 128 check... the length message also echoes it) into
 *    CassqlValidationError.message: log forging / reflected content if the app logs or
 *    returns `err.message`.
 *
 * Proposed fix (patch): a safe `describeInput(v)` (typeof + truncated, escaped preview) for
 * messages; validate `$mapSet` operand shape (`{ key, value }` own props, key !== undefined);
 * validate delete selectors.
 *
 * Regression tests: they failed on cassql 1.0.0 and pass since 2.0.0.
 */
import { describe, it, expect } from "vitest";
import { CassqlValidationError, buildSelectQuery, buildUpdateQuery, buildDeleteQuery } from "../../src/index";

describe("SEC-13 error robustness", () => {
  it("SEC-13a bigint / circular identifiers raise CassqlValidationError (not TypeError)", () => {
    const circ: any = {};
    circ.self = circ;
    expect(() => buildSelectQuery("t", {}, [10n as any])).toThrow(CassqlValidationError);
    expect(() => buildSelectQuery("t", {}, [circ])).toThrow(CassqlValidationError);
    expect(() => buildSelectQuery("t", {}, [], { orderBy: [circ] })).toThrow(CassqlValidationError);
  });

  it("SEC-13b malformed $mapSet operands raise CassqlValidationError", () => {
    expect(() => buildUpdateQuery("t", { m: { $mapSet: null } }, { id: 1 }, { strict: false })).toThrow(CassqlValidationError);
    expect(() => buildUpdateQuery("t", { m: { $mapSet: "x" } as any }, { id: 1 }, { strict: false })).toThrow(CassqlValidationError);
  });

  it("SEC-13c malformed delete selectors raise CassqlValidationError", () => {
    expect(() => buildDeleteQuery("t", { id: 1 }, { columns: [null as any] })).toThrow(CassqlValidationError);
  });

  it("SEC-13d rejected identifiers are not reflected verbatim (no raw newlines, bounded length)", () => {
    const evil = "x\nINFO forged log line " + "A".repeat(5000);
    let msg = "";
    try {
      buildSelectQuery("t", {}, [evil]);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).not.toBe("");
    expect(msg).not.toContain("\n");
    expect(msg.length).toBeLessThan(400);
  });
});
