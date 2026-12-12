/**
 * Regression guards for the README security claims that WERE verified (the "elenenler" /
 * ruled-out list of the security review). Unlike the secNN files, these PASS today and must
 * keep passing after the fixes.
 */
import { describe, it, expect } from "vitest";
import { Readable } from "node:stream";
import { types } from "cassandra-driver";
import {
  Model,
  CassqlValidationError,
  CassqlUnsupportedError,
  buildSelectQuery,
  buildCountQuery,
  buildInsertQuery,
  buildUpdateQuery,
  buildDeleteQuery,
} from "../../src/index";
import { attacker, mockClient } from "./helpers";

const INJ = ["a OR 1=1", "a;DROP", "a--", "a b", "a\n", "\"a\"", "a.b", "a)", "*", "1a", "ä", "a\u0000", "a$"];

describe("Claim 2 — every identifier path is validated", () => {
  it.each(INJ)("rejects %j on every identifier position", (bad) => {
    const V = CassqlValidationError;
    expect(() => buildSelectQuery("t", {}, [bad])).toThrow(V); // attributes
    expect(() => buildSelectQuery("t", { [bad]: 1 }, [])).toThrow(V); // where column
    expect(() => buildSelectQuery("t", {}, [], { orderBy: { column: bad, order: "asc" } })).toThrow(V);
    expect(() => buildSelectQuery("t", {}, [], { orderBy: { column: ["a", bad], order: "asc" } })).toThrow(V);
    expect(() => buildSelectQuery("t", {}, [], { orderBy: [{ column: bad, order: "desc" }] })).toThrow(V);
    expect(() => buildSelectQuery("t", { $token: { columns: [bad], op: "$gt", value: [1] } }, [], { strict: false })).toThrow(V);
    expect(() => buildCountQuery("t", { [bad]: 1 })).toThrow(V);
    expect(() => buildInsertQuery("t", { [bad]: 1 })).toThrow(V);
    for (const op of [{ $append: 1 }, { $prepend: 1 }, { $add: 1 }, { $remove: 1 }, { $inc: 1 },
      { $mapSet: { key: "k", value: 1 } }, { $listSetIndex: { index: 0, value: 1 } }, 5]) {
      expect(() => buildUpdateQuery("t", { [bad]: op }, { id: 1 })).toThrow(V);
    }
    expect(() => buildUpdateQuery("t", { a: 1 }, { id: 1 }, { if: { [bad]: 1 } })).toThrow(V);
    expect(() => buildDeleteQuery("t", { id: 1 }, { if: { [bad]: 1 } })).toThrow(V);
    expect(() => buildDeleteQuery("t", { id: 1 }, { columns: [bad] })).toThrow(V);
    expect(() => buildDeleteQuery("t", { id: 1 }, { columns: [{ column: bad, key: 1 }] })).toThrow(V);
    if (bad !== "a.b") expect(() => buildSelectQuery(bad, {}, [])).toThrow(V); // "a.b" is a valid keyspace.table ref
    expect(() => buildSelectQuery(`ks.${bad}`, {}, [])).toThrow(V);
    expect(() => new Model(`${bad}.t`, mockClient() as any)).toThrow(V);
  });

  it("regex is anchored, has no global flag and rejects trailing newline / >128 chars", () => {
    for (let i = 0; i < 3; i++) expect(() => buildSelectQuery("t", {}, ["ok\n"])).toThrow(CassqlValidationError);
    expect(buildSelectQuery("t", {}, ["a".repeat(128)]).query).toContain("a".repeat(128));
    expect(() => buildSelectQuery("t", {}, ["a".repeat(129)])).toThrow(CassqlValidationError);
    expect(() => buildSelectQuery("ks.t.x", {}, [])).toThrow(CassqlValidationError);
    expect(() => buildSelectQuery("t", {}, ["SeLeCt"])).toThrow(CassqlValidationError);
  });

  it("ORDER BY direction is an exact allowlist", () => {
    for (const order of ["ASC", "desc ", "desc; DROP", ["asc"], 1]) {
      expect(() => buildSelectQuery("t", {}, [], { orderBy: { column: "a", order: order as any } })).toThrow(
        CassqlValidationError
      );
    }
  });
});

describe("Claim 1 — values travel as bind parameters with prepare: true", () => {
  it("map keys, list indexes, delete keys, TTL/TIMESTAMP and $in values are bound", () => {
    const evil = "x'); DROP TABLE t; --";
    expect(buildUpdateQuery("t", { m: { $mapSet: { key: evil, value: evil } } }, { id: evil }, { strict: false })).toEqual({
      query: "UPDATE t SET m[?] = ? WHERE id = ?",
      params: [evil, evil, evil],
    });
    expect(buildUpdateQuery("t", { l: { $listSetIndex: { index: 2, value: evil } } }, { id: 1 }, { strict: false }).query).toBe(
      "UPDATE t SET l[?] = ? WHERE id = ?"
    );
    expect(buildDeleteQuery("t", { id: 1 }, { columns: [{ column: "m", key: evil }] })).toEqual({
      query: "DELETE m[?] FROM t WHERE id = ?",
      params: [evil, 1],
    });
    expect(buildInsertQuery("t", { a: evil }, { using: { ttl: 5, timestamp: 10 } })).toEqual({
      query: "INSERT INTO t (a) VALUES (?) USING TTL ? AND TIMESTAMP ?",
      params: [evil, 5, 10],
    });
    expect(buildSelectQuery("t", { a: { $in: [evil, evil] } }, [], { strict: false }).query).toBe("SELECT * FROM t WHERE a IN (?, ?)");
  });

  it("execute, stream and batch all use prepare: true", async () => {
    const client = mockClient();
    client.stream.mockReturnValue(Readable.from([]));
    const m = new Model("t", client as any);
    await m.find({ a: 1 });
    await m.raw("SELECT * FROM t WHERE a = ?", [1]);
    await m.stream({ a: 1 }, [], () => {});
    await Model.batchExecute(client as any, [m.buildInsert({ a: 1 })]);
    expect(client.execute.mock.calls.every((c) => c[2].prepare === true)).toBe(true);
    expect(client.stream.mock.calls[0]![2].prepare).toBe(true);
    expect(client.batch.mock.calls[0]![1].prepare).toBe(true);
  });

  it("listSetIndex / TTL reject non-integers", () => {
    for (const index of [-1, 1.5, "1", Number.NaN]) {
      expect(() => buildUpdateQuery("t", { l: { $listSetIndex: { index: index as any, value: 1 } } }, { id: 1 }, { strict: false })).toThrow(
        CassqlValidationError
      );
    }
    for (const ttl of [-1, 1.5, "60", 60n, Infinity]) {
      expect(() => buildInsertQuery("t", { a: 1 }, { using: { ttl: ttl as any } })).toThrow(CassqlValidationError);
    }
  });
});

describe("Claim 3 — $or and unknown operators throw", () => {
  it("rejects $or, unknown and prototype-named operators", () => {
    expect(() => buildSelectQuery("t", attacker('{"$or":[{"a":1}]}'), [], { strict: false })).toThrow(CassqlUnsupportedError);
    for (const op of ["$foo", "$where", "$regex", "__proto__", "constructor", "toString", "hasOwnProperty"]) {
      expect(() => buildSelectQuery("t", { a: attacker(`{"${op}":1}`) }, [], { strict: false })).toThrow();
    }
    expect(() => buildSelectQuery("t", { $token: { columns: ["id"], op: "toString" as any, value: [1] } }, [], { strict: false })).toThrow(
      CassqlUnsupportedError
    );
    expect(() => buildUpdateQuery("t", { a: { $apend: 1 } }, { id: 1 }, { strict: false })).toThrow(CassqlUnsupportedError);
  });

  it("driver value types and arrays are bound, not treated as operator objects", () => {
    const vals = [types.Uuid.random(), types.TimeUuid.now(), types.Long.fromNumber(5), types.LocalDate.now(),
      types.InetAddress.fromString("1.2.3.4"), types.BigDecimal.fromString("1.5"), new Date(), Buffer.from("x"), [1, 2]];
    for (const v of vals) {
      expect(buildSelectQuery("t", { a: v as any }, [])).toEqual({ query: "SELECT * FROM t WHERE a = ?", params: [v] });
      expect(buildUpdateQuery("t", { a: v }, { id: 1 }).query).toBe("UPDATE t SET a = ? WHERE id = ?");
    }
  });

  it("nested operator objects are not interpreted recursively", () => {
    const deep = attacker('{"$eq":{"$ne":{"$gt":1}}}');
    expect(buildSelectQuery("t", { a: deep }, [], { strict: false })).toEqual({ query: "SELECT * FROM t WHERE a = ?", params: [deep.$eq] });
  });

  it("JSON __proto__ keys never mutate prototypes (they become a column name and fail server-side)", () => {
    const q = buildSelectQuery("t", attacker('{"__proto__":{"$gt":1}}'), [], { strict: false });
    expect(q.query).toBe("SELECT * FROM t WHERE __proto__ > ?");
    expect(({} as any).$gt).toBeUndefined();
  });
});

describe("Claim 4 — ALLOW FILTERING is off by default", () => {
  it("is absent unless allowFiltering === true", () => {
    expect(buildSelectQuery("t", { a: 1 }, []).query).not.toContain("ALLOW FILTERING");
    expect(buildCountQuery("t", { a: 1 }).query).not.toContain("ALLOW FILTERING");
    expect(buildSelectQuery("t", { a: 1 }, [], { allowFiltering: false }).query).not.toContain("ALLOW FILTERING");
  });
});

describe("Claim 5 — raw() and buildBatch keep params separate", () => {
  it("raw forwards query and params untouched; buildBatch concatenates params in order", async () => {
    const client = mockClient();
    const m = new Model("t", client as any);
    await m.raw("SELECT * FROM t WHERE a = ?", ["x' OR '1'='1"]);
    expect(client.execute.mock.calls[0]!.slice(0, 2)).toEqual(["SELECT * FROM t WHERE a = ?", ["x' OR '1'='1"]]);
    const b = Model.buildBatch([m.buildInsert({ a: 1 }), m.buildUpdate({ a: 2 }, { id: 3 })], { using: { timestamp: 9 } });
    expect(b.params).toEqual([9, 1, 2, 3]);
    expect(b.query).not.toMatch(/'/);
  });
});

describe("Resource limits that exist", () => {
  it("$in and $token.value are capped at 2000", () => {
    expect(() => buildSelectQuery("t", { a: { $in: Array(2001).fill(1) } }, [], { strict: false })).toThrow(CassqlValidationError);
    expect(buildSelectQuery("t", { a: { $in: Array(2000).fill(1) } }, [], { strict: false }).params).toHaveLength(2000);
  });
});
