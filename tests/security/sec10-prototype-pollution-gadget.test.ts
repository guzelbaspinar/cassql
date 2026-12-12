/**
 * SEC-10 — Inherited (prototype) properties are honoured as options / `$token`.
 *
 * Conditions and data are iterated with Object.entries (own keys only — good), but
 * `conditions.$token`, `options.allowFiltering`, `options.ifExists`, `options.using`, ...
 * are read with plain property access, which walks the prototype chain. If any other
 * dependency of the application suffers a prototype-pollution bug, cassql becomes a gadget:
 * every SELECT gets `ALLOW FILTERING`, every query gets a `TOKEN(...)` clause, etc.
 * (Requires a separate pollution primitive — cassql itself never assigns user keys.)
 *
 * Proposed fix (patch): read options/`$token` only via `Object.hasOwn` (or copy own props
 * into a null-prototype object first); in conditions.ts use `Object.hasOwn(conditions, "$token")`
 * and `Object.hasOwn(conditions, "$or")`.
 *
 * Regression tests: they failed on cassql 1.0.0 and pass since 2.0.0.
 */
import { describe, it, expect, afterEach } from "vitest";
import { buildSelectQuery, buildUpdateQuery, buildInsertQuery } from "../../src/index";

const proto = Object.prototype as any;
const polluted: string[] = [];
function pollute(key: string, value: unknown) {
  proto[key] = value;
  polluted.push(key);
}
afterEach(() => {
  for (const k of polluted.splice(0)) delete proto[k];
});

describe("SEC-10 prototype pollution gadget", () => {
  it("SEC-10a polluted $token does not add a TOKEN() clause", () => {
    pollute("$token", { columns: ["id"], op: "$gt", value: [0] });
    expect(buildSelectQuery("t", { id: 5 }, []).query).toBe("SELECT * FROM t WHERE id = ?");
  });

  it("SEC-10b polluted allowFiltering / distinct do not change SELECT", () => {
    pollute("allowFiltering", true);
    pollute("distinct", true);
    expect(buildSelectQuery("t", { a: 5 }, []).query).toBe("SELECT * FROM t WHERE a = ?");
  });

  it("SEC-10c polluted ifExists / using do not change UPDATE / INSERT", () => {
    pollute("ifExists", true);
    pollute("using", { ttl: 1 });
    expect(buildUpdateQuery("t", { a: 1 }, { id: 5 }).query).toBe("UPDATE t SET a = ? WHERE id = ?");
    expect(buildInsertQuery("t", { a: 1 }).query).toBe("INSERT INTO t (a) VALUES (?)");
  });
});
