import { describe, it, expect, vi } from "vitest";
import {
  Model,
  op,
  upd,
  isTrustedOperator,
  CassqlValidationError,
  CassqlUnsupportedError,
  buildSelectQuery,
  buildCountQuery,
  buildUpdateQuery,
  buildDeleteQuery,
} from "../src/index";

const json = <T = any>(s: string): T => JSON.parse(s);
const mockClient = () => ({ execute: vi.fn().mockResolvedValue({ rows: [] }), batch: vi.fn(), stream: vi.fn() });

describe("op.* — trusted condition operators (accepted in strict mode)", () => {
  it("builds every comparison operator under the default strict mode", () => {
    const { query, params } = buildSelectQuery(
      "t",
      {
        a: op.eq(1),
        b: op.gt(2),
        c: op.gte(3),
        d: op.lt(4),
        e: op.lte(5),
        f: op.in([6, 7]),
        g: op.contains("x"),
        h: op.containsKey("k"),
      },
      []
    );
    expect(query).toBe(
      "SELECT * FROM t WHERE a = ? AND b > ? AND c >= ? AND d < ? AND e <= ? AND f IN (?, ?) AND g CONTAINS ? AND h CONTAINS KEY ?"
    );
    expect(params).toEqual([1, 2, 3, 4, 5, 6, 7, "x", "k"]);
  });

  it("op.range combines bounds on one column", () => {
    expect(buildSelectQuery("t", { price: op.range({ gte: 100, lte: 200 }) }, [])).toEqual({
      query: "SELECT * FROM t WHERE price >= ? AND price <= ?",
      params: [100, 200],
    });
    expect(buildSelectQuery("t", { ts: op.range({ gt: 1, lt: 9 }) }, []).query).toBe("SELECT * FROM t WHERE ts > ? AND ts < ?");
  });

  it("op.token is the trusted value for the $token key", () => {
    expect(buildSelectQuery("t", { $token: op.token(["id"], "gt", [42]) }, [])).toEqual({
      query: "SELECT * FROM t WHERE TOKEN(id) > TOKEN(?)",
      params: [42],
    });
    expect(buildCountQuery("t", { $token: op.token(["a", "b"], "lte", [1, 2]) }).query).toBe(
      "SELECT COUNT(*) FROM t WHERE TOKEN(a, b) <= TOKEN(?, ?)"
    );
  });

  it("works in LWT `if` and in delete conditions", () => {
    expect(buildUpdateQuery("t", { v: 1 }, { id: 1 }, { if: { version: op.lt(5) } }).query).toBe(
      "UPDATE t SET v = ? WHERE id = ? IF version < ?"
    );
    expect(buildDeleteQuery("messages", { user_id: 1, msg_id: op.lt(100) }).query).toBe(
      "DELETE FROM messages WHERE user_id = ? AND msg_id < ?"
    );
  });

  it("JSON look-alikes and copies of helper objects stay untrusted", () => {
    expect(() => buildSelectQuery("t", { a: json('{"$gt":1}') }, [])).toThrow(CassqlValidationError);
    expect(() => buildSelectQuery("t", { a: { ...op.gt(1) } }, [])).toThrow(CassqlValidationError);
    expect(() => buildSelectQuery("t", { a: Object.assign({}, op.gt(1)) }, [])).toThrow(CassqlValidationError);
    expect(() => buildSelectQuery("t", json('{"$token":{"columns":["id"],"op":"$gt","value":[0]}}'), [])).toThrow(
      CassqlValidationError
    );
    expect(() => buildSelectQuery("t", { $token: { ...op.token(["id"], "gt", [0]) } }, [])).toThrow(CassqlValidationError);
    expect(isTrustedOperator(op.gt(1))).toBe(true);
    expect(isTrustedOperator(json('{"$gt":1}'))).toBe(false);
    expect(isTrustedOperator(null)).toBe(false);
    expect(isTrustedOperator("x")).toBe(false);
  });

  it("helper objects are frozen and their marker is invisible to JSON / enumeration", () => {
    const o = op.in([1, 2]);
    expect(Object.isFrozen(o)).toBe(true);
    expect(Object.keys(o)).toEqual(["$in"]);
    expect(JSON.stringify(o)).toBe('{"$in":[1,2]}');
    const src = [1, 2];
    const copied = op.in(src);
    src.push(3);
    expect(copied.$in).toEqual([1, 2]); // the array is copied
  });

  it("protects user-supplied fields in the same call (the point of the helpers)", async () => {
    const client = mockClient();
    const Products = new Model("shop.products", client as any);
    const body = json('{"category":{"$ne":""},"min":"10"}');

    await expect(Products.find({ category: body.category, price: op.gte(Number(body.min)) })).rejects.toBeInstanceOf(
      CassqlValidationError
    );
    expect(client.execute).not.toHaveBeenCalled();

    await Products.find({ category: "books", price: op.gte(Number(body.min)) });
    expect(client.execute).toHaveBeenCalledWith(
      "SELECT * FROM shop.products WHERE category = ? AND price >= ?",
      ["books", 10],
      expect.objectContaining({ prepare: true })
    );
  });

  it("values inside a helper are always bound, never interpreted", () => {
    const evil = json('{"$ne":""}');
    expect(buildSelectQuery("t", { a: op.eq(evil) }, [])).toEqual({ query: "SELECT * FROM t WHERE a = ?", params: [evil] });
  });

  it("still enforces maxInListSize and unknown-operator rules", () => {
    expect(() => buildSelectQuery("t", { a: op.in([1, 2, 3]) }, [], { maxInListSize: 2 })).toThrow(CassqlValidationError);
    expect(() => buildSelectQuery("t", { $token: op.token(["id"], "gt", [1, 2]) }, [])).toThrow(CassqlValidationError);
  });

  it("validates helper arguments", () => {
    const V = CassqlValidationError;
    expect(() => op.gt(undefined as any)).toThrow(V);
    expect(() => op.in([])).toThrow(V);
    expect(() => op.in("a" as any)).toThrow(V);
    expect(() => op.range({})).toThrow(V);
    expect(() => op.range({ between: 1 } as any)).toThrow(V);
    expect(() => op.range({ toString: 1 } as any)).toThrow(V);
    expect(() => op.range(null as any)).toThrow(V);
    expect(() => op.range({ gte: undefined })).toThrow(V);
    expect(() => op.token(["id"], "ne" as any, [1])).toThrow(V);
    expect(() => op.token(["id"], "toString" as any, [1])).toThrow(V);
    expect(() => op.token([], "gt", [1])).toThrow(V);
    expect(() => op.token(["id"], "gt", [])).toThrow(V);
    expect(op.ne("x")).toEqual({ $ne: "x" });
  });
});

describe("upd.* — trusted update operators (accepted in strict mode)", () => {
  it("builds every collection / counter operator under the default strict mode", () => {
    const { query, params } = buildUpdateQuery(
      "t",
      {
        l1: upd.append("x"),
        l2: upd.prepend(["a", "b"]),
        s1: upd.add(new Set(["y"])),
        s2: upd.remove(["z"]),
        m1: upd.mapSet("color", "red"),
        l3: upd.listSetIndex(0, "first"),
      },
      { id: 1 }
    );
    expect(query).toBe(
      "UPDATE t SET l1 = l1 + ?, l2 = ? + l2, s1 = s1 + ?, s2 = s2 - ?, m1[?] = ?, l3[?] = ? WHERE id = ?"
    );
    expect(params).toEqual([["x"], ["a", "b"], new Set(["y"]), ["z"], "color", "red", 0, "first", 1]);
    expect(buildUpdateQuery("c", { hits: upd.inc(-2) }, { id: 1 }).query).toBe("UPDATE c SET hits = hits + ? WHERE id = ?");
    expect(buildUpdateQuery("c", { hits: upd.inc(5n) }, { id: 1 }).params).toEqual([5n, 1]);
  });

  it("upd.raw writes an object with $-keys literally in strict mode", () => {
    const literal = { $append: "not an operator" };
    expect(buildUpdateQuery("t", { meta: upd.raw(literal) }, { id: 1 })).toEqual({
      query: "UPDATE t SET meta = ? WHERE id = ?",
      params: [literal, 1],
    });
  });

  it("request JSON look-alikes are rejected while upd.* in the same call works", async () => {
    const client = mockClient();
    const Users = new Model("app.users", client as any);
    const body = json('{"roles":{"$remove":["user"]}}');
    await expect(Users.update({ roles: body.roles, visits: upd.inc(1) }, { id: 1 })).rejects.toBeInstanceOf(
      CassqlValidationError
    );
    await Users.update({ nickname: "x", visits: upd.inc(1) }, { id: 1 });
    expect(client.execute.mock.calls[0]?.[0]).toBe("UPDATE app.users SET nickname = ?, visits = visits + ? WHERE id = ?");
  });

  it("validates helper arguments", () => {
    const V = CassqlValidationError;
    expect(() => upd.inc(Number.NaN)).toThrow(V);
    expect(() => upd.inc("1" as any)).toThrow(V);
    expect(() => upd.listSetIndex(-1, "x")).toThrow(V);
    expect(() => upd.listSetIndex(1.5, "x")).toThrow(V);
    expect(() => upd.mapSet(undefined, "x")).toThrow(V);
    expect(() => upd.append(undefined)).toThrow(V);
  });

  it("an upd.* helper used as a condition is still an unknown operator", () => {
    expect(() => buildSelectQuery("t", { a: upd.append("x") as any }, [])).toThrow(CassqlUnsupportedError);
  });
});
