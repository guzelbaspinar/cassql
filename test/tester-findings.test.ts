// Regression tests for the findings of the cassql-tester live run against 2.0.0 (fixed in 2.1.0).
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Readable } from "node:stream";
import { types } from "cassandra-driver";
import { Model } from "../src/model";
import { CassandraClient } from "../src/client";
import { coerceBindValue, coerceBindParams, bigIntEncodingOf } from "../src/util/bind";
import { buildSelectQuery } from "../src/query/select";
import { buildUpdateQuery } from "../src/query/update";
import { buildDeleteQuery } from "../src/query/delete";
import { buildConditionClauses } from "../src/util/conditions";
import { assertValidIdentifier } from "../src/util/identifiers";
import { buildOrderByClause } from "../src/util/orderBy";
import { op, upd } from "../src/util/op";
import { CassqlExecutionError, CassqlNotAppliedError, CassqlValidationError } from "../src/util/errors";

function mockClient(options?: unknown) {
  return { execute: vi.fn(), batch: vi.fn(), stream: vi.fn(), options };
}

const INT64_MAX = 2n ** 63n - 1n;
const INT64_MIN = -(2n ** 63n);

describe("3.1 bigint outside the int64 range is rejected instead of wrapping", () => {
  it("accepts both int64 bounds and converts them to Long", () => {
    expect((coerceBindValue(INT64_MAX) as types.Long).toString()).toBe(INT64_MAX.toString());
    expect((coerceBindValue(INT64_MIN) as types.Long).toString()).toBe(INT64_MIN.toString());
  });

  it("rejects 2^63, 2^64+5 and -(2^63)-1, also inside collections", () => {
    for (const v of [2n ** 63n, 2n ** 64n + 5n, INT64_MIN - 1n]) {
      expect(() => coerceBindValue(v)).toThrow(CassqlValidationError);
      expect(() => coerceBindValue([v])).toThrow(/outside the 64-bit range/);
      expect(() => coerceBindValue(new Set([v]))).toThrow(CassqlValidationError);
      expect(() => coerceBindValue(new Map([["k", v]]))).toThrow(CassqlValidationError);
      expect(() => coerceBindValue({ k: v })).toThrow(CassqlValidationError);
    }
  });

  it("rejects before anything reaches the driver (find, update, batch)", async () => {
    const client = mockClient();
    const M = new Model("t", client as any);
    await expect(M.find({ id: 2n ** 64n + 5n })).rejects.toBeInstanceOf(CassqlValidationError);
    await expect(M.update({ bi: 2n ** 63n }, { id: 1 })).rejects.toBeInstanceOf(CassqlValidationError);
    await expect(M.stream({ id: 2n ** 63n }, [], () => {})).rejects.toBeInstanceOf(CassqlValidationError);
    await expect(
      Model.batchExecute(client as any, [M.buildUpdate({ bi: 2n ** 64n }, { id: 1 })])
    ).rejects.toBeInstanceOf(CassqlValidationError);
    expect(client.execute).not.toHaveBeenCalled();
    expect(client.stream).not.toHaveBeenCalled();
    expect(client.batch).not.toHaveBeenCalled();
  });

  it("with the driver's useBigIntAsVarint, an out-of-range bigint passes through raw (varint only)", () => {
    expect(coerceBindValue(2n ** 64n, { bigIntAsVarint: true })).toBe(2n ** 64n);
    // with both flags every bigint is left to the driver (bigint and varint columns)
    expect(coerceBindParams([5n, 2n ** 70n], { bigIntAsLong: true, bigIntAsVarint: true })).toEqual([5n, 2n ** 70n]);
    expect(() => coerceBindValue(2n ** 64n)).toThrow(/types\.Integer/);
  });
});

describe("3.2 driver encoding.useBigIntAsLong", () => {
  it("reads the flags from client.options.encoding (none on a mock)", () => {
    expect(bigIntEncodingOf(mockClient())).toEqual({ bigIntAsLong: false, bigIntAsVarint: false });
    expect(bigIntEncodingOf(undefined)).toEqual({ bigIntAsLong: false, bigIntAsVarint: false });
    expect(bigIntEncodingOf(mockClient({ encoding: { useBigIntAsLong: true, useBigIntAsVarint: true } }))).toEqual({
      bigIntAsLong: true,
      bigIntAsVarint: true,
    });
  });

  it("leaves in-range bigints as bigint when the driver encodes them itself, still range-checked", () => {
    expect(coerceBindParams([42n, [7n]], { bigIntAsLong: true })).toEqual([42n, [7n]]);
    expect(() => coerceBindValue(2n ** 63n, { bigIntAsLong: true })).toThrow(CassqlValidationError);
  });

  it("Model, stream and batchExecute bind native bigint for such a client", async () => {
    const client = mockClient({ encoding: { useBigIntAsLong: true } });
    client.execute.mockResolvedValue({ rows: [] });
    client.batch.mockResolvedValue({});
    client.stream.mockReturnValue(Readable.from([]));
    const M = new Model("t", client as any);
    await M.insert({ id: 71, bi: 42n });
    expect(client.execute.mock.calls[0][1]).toEqual([71, 42n]);
    await M.stream({ bi: 5n }, [], () => {});
    expect(client.stream.mock.calls[0][1]).toEqual([5n]);
    await Model.batchExecute(client as any, [M.buildInsert({ id: 1, bi: 9n })]);
    expect(client.batch.mock.calls[0][0][0].params).toEqual([1, 9n]);
  });
});

describe("4-E bigint inside plain objects (map / UDT values)", () => {
  it("converts nested bigint in a plain object and keeps __proto__ an own key", () => {
    const out = coerceBindValue({ a: 5n, nested: { b: [6n] } }) as Record<string, any>;
    expect(out.a).toBeInstanceOf(types.Long);
    expect(out.nested.b[0]).toBeInstanceOf(types.Long);
    const evil = coerceBindValue(JSON.parse('{"__proto__":{"x":1}}')) as object;
    expect(Object.prototype.hasOwnProperty.call(evil, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(evil)).toBe(Object.prototype);
    expect(({} as any).x).toBeUndefined();
  });

  it("upd.add({ b: 6n }) binds a Long", async () => {
    const client = mockClient();
    client.execute.mockResolvedValue({});
    await new Model("t", client as any).update({ mb: upd.add({ b: 6n }) }, { id: 1 });
    expect((client.execute.mock.calls[0][1][0] as any).b).toBeInstanceOf(types.Long);
  });

  it("rejects a circular value with CassqlValidationError; shared (non-circular) references are fine", async () => {
    const o: any = { a: 1 };
    o.self = o;
    expect(() => coerceBindValue(o)).toThrow(/circular/);
    const arr: any[] = [1];
    arr.push(arr);
    expect(() => coerceBindValue(arr)).toThrow(CassqlValidationError);
    const shared = { x: 1n };
    const out = coerceBindValue({ a: shared, b: [shared] }) as any;
    expect(out.a.x).toBeInstanceOf(types.Long);
    expect(out.b[0].x).toBeInstanceOf(types.Long);
    const client = mockClient();
    await expect(new Model("t", client as any).insert({ id: 1, udt: o })).rejects.toBeInstanceOf(CassqlValidationError);
    expect(client.execute).not.toHaveBeenCalled();
  });

  it("leaves class instances (driver types) untouched", () => {
    const uuid = types.Uuid.random();
    expect(coerceBindValue(uuid)).toBe(uuid);
  });
});

describe("4-A / 4-B empty IF and empty delete columns are rejected", () => {
  it("update / delete with if: {} throw instead of writing unconditionally", () => {
    expect(() => buildUpdateQuery("t", { a: 1 }, { id: 1 }, { if: {} })).toThrow(/at least one condition/);
    expect(() => buildDeleteQuery("t", { id: 1 }, { if: {} })).toThrow(CassqlValidationError);
    expect(() => buildDeleteQuery("t", { id: 1 }, { if: { $token: undefined } })).toThrow(CassqlValidationError);
  });

  it("if: null is no longer silently ignored", () => {
    expect(() => buildUpdateQuery("t", { a: 1 }, { id: 1 }, { if: null as any })).toThrow(CassqlValidationError);
  });

  it("ifExists together with an empty if is still the mutually-exclusive error", () => {
    expect(() => buildUpdateQuery("t", { a: 1 }, { id: 1 }, { ifExists: true, if: {} })).toThrow(/either/);
    expect(() => buildDeleteQuery("t", { id: 1 }, { ifExists: true, if: {} })).toThrow(/either/);
  });

  it("a non-empty if still works", () => {
    expect(buildUpdateQuery("t", { a: 1 }, { id: 1 }, { if: { v: 2 } }).query).toBe("UPDATE t SET a = ? WHERE id = ? IF v = ?");
  });

  it("delete columns: [] throws instead of deleting the whole row", () => {
    expect(() => buildDeleteQuery("t", { id: 1 }, { columns: [] })).toThrow(/omit columns/);
    expect(buildDeleteQuery("t", { id: 1 }).query).toBe("DELETE FROM t WHERE id = ?");
  });
});

describe("4-C insertOrThrow always uses IF NOT EXISTS", () => {
  let client: ReturnType<typeof mockClient>;
  let M: Model;
  beforeEach(() => {
    client = mockClient();
    M = new Model("t", client as any);
  });

  it("adds IF NOT EXISTS even when the option is omitted, and throws when a row exists", async () => {
    client.execute.mockResolvedValue({ rows: [{ "[applied]": false, id: 1 }] });
    const err = await M.insertOrThrow({ id: 1, name: "x" }).catch((e) => e);
    expect(err).toBeInstanceOf(CassqlNotAppliedError);
    expect(client.execute.mock.calls[0][0]).toBe("INSERT INTO t (id, name) VALUES (?, ?) IF NOT EXISTS");
  });

  it("resolves when applied; ifNotExists: true is still accepted", async () => {
    client.execute.mockResolvedValue({ rows: [{ "[applied]": true }] });
    await expect(M.insertOrThrow({ id: 1 }, { ifNotExists: true })).resolves.toBeUndefined();
  });

  it("rejects using.timestamp client-side (Cassandra refuses custom timestamps on conditional writes)", async () => {
    await expect(M.insertOrThrow({ id: 1 }, { using: { timestamp: 1000 } })).rejects.toThrow(/using.timestamp/);
    expect(client.execute).not.toHaveBeenCalled();
    client.execute.mockResolvedValue({ rows: [{ "[applied]": true }] });
    await M.insertOrThrow({ id: 1 }, { using: { ttl: 60 } });
    expect(client.execute.mock.calls[0][0]).toBe("INSERT INTO t (id) VALUES (?) IF NOT EXISTS USING TTL ?");
  });

  it("rejects an explicit ifNotExists other than true", async () => {
    await expect(M.insertOrThrow({ id: 1 }, { ifNotExists: false })).rejects.toThrow(/always uses IF NOT EXISTS/);
    await expect(M.insertOrThrow({ id: 1 }, { ifNotExists: "true" as any })).rejects.toBeInstanceOf(CassqlValidationError);
    expect(client.execute).not.toHaveBeenCalled();
  });
});

describe("3.3 / 4-G / 4-H stream and exec options", () => {
  let client: ReturnType<typeof mockClient>;
  let M: Model;
  beforeEach(() => {
    client = mockClient();
    M = new Model("t", client as any);
  });

  it("autoPage: false reads exactly one page via execute and resolves to its pageState", async () => {
    client.execute.mockResolvedValue({ rows: [{ id: 1 }, { id: 2 }], pageState: "ab01" });
    const seen: unknown[] = [];
    const onEnd = vi.fn();
    const r = await M.stream({ pk: 1 }, [], (row) => void seen.push(row.id), onEnd, {
      autoPage: false,
      fetchSize: 2,
      pageState: "00ff",
    });
    expect(seen).toEqual([1, 2]);
    expect(onEnd).toHaveBeenCalledOnce();
    expect(r).toEqual({ pageState: "ab01" });
    expect(client.stream).not.toHaveBeenCalled();
    expect(client.execute.mock.calls[0][2]).toMatchObject({ prepare: true, fetchSize: 2, pageState: "00ff" });
  });

  it("autoPage: false awaits onRead sequentially and propagates its error unwrapped", async () => {
    client.execute.mockResolvedValue({ rows: [{ id: 1 }, { id: 2 }] });
    const boom = new Error("cb");
    const onEnd = vi.fn();
    const err = await M.stream({}, [], () => {
      throw boom;
    }, onEnd, { autoPage: false }).catch((e) => e);
    expect(err).toBe(boom);
    expect(onEnd).not.toHaveBeenCalled();
  });

  it("the last page's null pageState is reported as undefined (stream and findPage)", async () => {
    client.execute.mockResolvedValue({ rows: [{ id: 1 }], pageState: null });
    await expect(M.stream({}, [], () => {}, undefined, { autoPage: false })).resolves.toEqual({ pageState: undefined });
    const page = await M.findPage({}, []);
    expect(page.pageState).toBeUndefined();
  });

  it("autoPage: false with no rows / undefined result still calls onEnd", async () => {
    client.execute.mockResolvedValue(undefined);
    const onEnd = vi.fn();
    await expect(M.stream({}, [], () => {}, onEnd, { autoPage: false })).resolves.toEqual({ pageState: undefined });
    expect(onEnd).toHaveBeenCalledOnce();
  });

  it("autoPage: false driver failure → logged CassqlExecutionError with the driver message", async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const L = new Model("t", client as any, logger);
    client.execute.mockRejectedValue(new Error("unconfigured table"));
    const err = await L.stream({}, [], () => {}, undefined, { autoPage: false }).catch((e) => e);
    expect(err).toBeInstanceOf(CassqlExecutionError);
    expect(err.message).toBe("Cassandra stream error: unconfigured table");
    expect(logger.error).toHaveBeenCalledOnce();
  });

  it("streaming driver failure carries the driver message unless redactParams is set", async () => {
    client.stream.mockReturnValue(
      new Readable({
        objectMode: true,
        read() {
          this.destroy(new Error("read timeout"));
        },
      })
    );
    const err = await M.stream({}, [], () => {}).catch((e) => e);
    expect(err.message).toBe("Cassandra stream error: read timeout");

    client.stream.mockReturnValue(
      new Readable({
        objectMode: true,
        read() {
          this.destroy(new Error("secret value"));
        },
      })
    );
    const R = new Model("t", client as any, undefined, { redactParams: (p) => p.map(() => "***") });
    const red = await R.stream({}, [], () => {}).catch((e) => e);
    expect(red.message).toBe("Cassandra stream error");
  });

  it("autoPage: true resolves to {} and forwards readTimeout / isIdempotent / pageState / consistency", async () => {
    client.stream.mockReturnValue(Readable.from([{ id: 1 }]));
    const r = await M.stream({}, [], () => {}, undefined, {
      readTimeout: 500,
      isIdempotent: true,
      pageState: "0a",
      consistency: types.consistencies.localQuorum,
    });
    expect(r).toEqual({});
    expect(client.stream.mock.calls[0][2]).toMatchObject({
      prepare: true,
      autoPage: true,
      readTimeout: 500,
      isIdempotent: true,
      pageState: "0a",
      consistency: types.consistencies.localQuorum,
    });
  });

  it("stream validates exec options like find does (nothing reaches the driver)", async () => {
    for (const bad of [{ readTimeout: "abc" }, { isIdempotent: "yes" }, { pageState: "zz" }, { maxRows: 0 }]) {
      await expect(M.stream({}, [], () => {}, undefined, bad as any)).rejects.toBeInstanceOf(CassqlValidationError);
    }
    expect(client.stream).not.toHaveBeenCalled();
  });

  it("stream maxRows: more rows reject with CassqlValidationError and destroy the stream", async () => {
    const source = Readable.from([{ id: 1 }, { id: 2 }, { id: 3 }]);
    const destroy = vi.spyOn(source, "destroy");
    client.stream.mockReturnValue(source);
    const seen: unknown[] = [];
    const err = await M.stream({}, [], (r) => void seen.push(r.id), undefined, { maxRows: 2 }).catch((e) => e);
    expect(err).toBeInstanceOf(CassqlValidationError);
    expect(err.message).toMatch(/maxRows \(2\)/);
    expect(seen).toEqual([1, 2]);
    expect(destroy).toHaveBeenCalled();
    expect(client.stream.mock.calls[0][2]).toMatchObject({ fetchSize: 3 });
  });

  it("stream maxRows with autoPage: false rejects before calling onRead", async () => {
    client.execute.mockResolvedValue({ rows: [{ id: 1 }, { id: 2 }] });
    const onRead = vi.fn();
    await expect(M.stream({}, [], onRead, undefined, { autoPage: false, maxRows: 1 })).rejects.toBeInstanceOf(
      CassqlValidationError
    );
    expect(onRead).not.toHaveBeenCalled();
  });

  it("stream maxRows not exceeded completes normally", async () => {
    client.stream.mockReturnValue(Readable.from([{ id: 1 }]));
    await expect(M.stream({}, [], () => {}, undefined, { maxRows: 1 })).resolves.toEqual({});
  });

  it("4-H maxRows caps fetchSize at maxRows + 1 (driver default, client default, explicit)", async () => {
    client.execute.mockResolvedValue({ rows: [] });
    await M.find({}, [], { maxRows: 10 });
    expect(client.execute.mock.calls[0][2].fetchSize).toBe(11);
    await M.find({}, [], { maxRows: 10, fetchSize: 4 });
    expect(client.execute.mock.calls[1][2].fetchSize).toBe(4);
    await M.find({}, [], { maxRows: 100000 });
    expect(client.execute.mock.calls[2][2].fetchSize).toBe(5000);
    await M.find({}, [], { autoPage: true, maxRows: 10 });
    expect(client.execute.mock.calls[3][2].fetchSize).toBe(11);
    await M.find({}, []);
    expect(client.execute.mock.calls[4][2].fetchSize).toBeUndefined();

    client.execute.mockResolvedValueOnce(undefined);
    await expect(M.find({}, [], { maxRows: 1 })).resolves.toEqual([]);

    const configured = mockClient({ queryOptions: { fetchSize: 7 } });
    configured.execute.mockResolvedValue({ rows: [] });
    await new Model("t", configured as any).find({}, [], { maxRows: 100 });
    expect(configured.execute.mock.calls[0][2].fetchSize).toBe(7);
  });

  it("onRead receives the Model's row type", async () => {
    client.stream.mockReturnValue(Readable.from([{ id: 1, name: "a" }]));
    const typed = new Model<{ id: number; name: string }>("t", client as any);
    const names: string[] = [];
    await typed.stream({}, [], (row) => void names.push(row.name));
    expect(names).toEqual(["a"]);
  });
});

describe("batchExecute result and error details", () => {
  it("returns { applied: true } for a plain batch and the LWT outcome for a conditional one", async () => {
    const client = mockClient();
    const M = new Model("t", client as any);
    client.batch.mockResolvedValueOnce(undefined);
    await expect(Model.batchExecute(client as any, [M.buildInsert({ id: 1 })])).resolves.toEqual({ applied: true });
    client.batch.mockResolvedValueOnce({ rows: [{ "[applied]": false, id: 1, v: 3 }] });
    await expect(
      Model.batchExecute(client as any, [M.buildUpdate({ v: 1 }, { id: 1 }, { if: { v: 2 } })])
    ).resolves.toEqual({ applied: false, existing: [{ "[applied]": false, id: 1, v: 3 }] });
    client.batch.mockResolvedValueOnce({ rows: [{ "[applied]": true }] });
    await expect(
      Model.batchExecute(client as any, [M.buildUpdate({ v: 1 }, { id: 1 }, { if: { v: 2 } })])
    ).resolves.toEqual({ applied: true });
  });

  it("a failure carries the driver message and the combined params (redacted message with redactParams)", async () => {
    const client = mockClient();
    const M = new Model("t", client as any);
    client.batch.mockRejectedValue(new Error("Batch too large"));
    const stmts = [M.buildInsert({ id: 1 }), M.buildInsert({ id: 2 })];
    const err = await Model.batchExecute(client as any, stmts, { using: { timestamp: 1000 } }).catch((e) => e);
    expect(err).toBeInstanceOf(CassqlExecutionError);
    expect(err.message).toBe("Cassandra batch error: Batch too large");
    expect(err.params).toEqual([1000, 1, 2]);
    const red = await Model.batchExecute(client as any, stmts, {}, undefined, (p) => p.map(() => "***")).catch((e) => e);
    expect(red.message).toBe("Cassandra batch error");
  });

  it("a not-applied batch returns every row; readTimeout / isIdempotent are validated and forwarded", async () => {
    const client = mockClient();
    const M = new Model("t", client as any);
    const rows = [
      { "[applied]": false, id: 1, v: 3 },
      { "[applied]": false, id: 2, v: 4 },
    ];
    client.batch.mockResolvedValueOnce({ rows });
    const stmts = [M.buildUpdate({ v: 1 }, { id: 1 }, { if: { v: 2 } }), M.buildUpdate({ v: 1 }, { id: 2 }, { if: { v: 2 } })];
    await expect(Model.batchExecute(client as any, stmts, { readTimeout: 500, isIdempotent: true })).resolves.toEqual({
      applied: false,
      existing: rows,
    });
    expect(client.batch.mock.calls[0][1]).toMatchObject({ readTimeout: 500, isIdempotent: true });
    await expect(Model.batchExecute(client as any, stmts, { readTimeout: "x" as any })).rejects.toThrow(/readTimeout/);
    await expect(Model.batchExecute(client as any, stmts, { isIdempotent: "yes" as any })).rejects.toThrow(/isIdempotent/);
    expect(client.batch).toHaveBeenCalledOnce();
  });

  it("validates the logger and redactParams arguments", async () => {
    const client = mockClient();
    const stmts = [new Model("t", client as any).buildInsert({ id: 1 })];
    await expect(Model.batchExecute(client as any, stmts, {}, {} as any)).rejects.toThrow(/error\(\) method/);
    await expect(Model.batchExecute(client as any, stmts, {}, undefined, "x" as any)).rejects.toThrow(/redactParams/);
    expect(client.batch).not.toHaveBeenCalled();
  });
});

describe("4-I logger validation", () => {
  it("Model requires a logger with error()", () => {
    const client = mockClient();
    expect(() => new Model("t", client as any, {} as any)).toThrow(/Model logger must be an object with an error\(\) method/);
    expect(() => new Model("t", client as any, null as any)).toThrow(CassqlValidationError);
    expect(() => new Model("t", client as any, { error: "x" } as any)).toThrow(CassqlValidationError);
    expect(() => new Model("t", client as any, { error: () => {} } as any)).not.toThrow();
    const fnLogger = Object.assign(() => {}, { info() {}, warn() {}, error() {} });
    expect(() => new Model("t", client as any, fnLogger as any)).not.toThrow();
  });

  it("CassandraClient requires a logger with info()", () => {
    expect(() => new CassandraClient({ contactPoints: ["127.0.0.1"], localDataCenter: "dc1" }, {} as any)).toThrow(
      /info\(\) method/
    );
    expect(() => new CassandraClient({ contactPoints: ["127.0.0.1"], localDataCenter: "dc1" }, null as any)).toThrow(
      CassqlValidationError
    );
    const fnLogger = Object.assign(() => {}, { info() {}, warn() {}, error() {} });
    expect(() => new CassandraClient({ contactPoints: ["127.0.0.1"], localDataCenter: "dc1" }, fnLogger as any)).not.toThrow();
  });
});

describe("4-J undefined condition values are rejected (never skipped)", () => {
  it("column value, operator operand, $in element and $token value", () => {
    expect(() => buildSelectQuery("t", { id: undefined }, [])).toThrow(/is undefined/);
    expect(() => buildConditionClauses({ a: { $gt: undefined } }, [], { strict: false })).toThrow(/requires a value/);
    expect(() => buildConditionClauses({ a: { $in: [1, undefined] } }, [], { strict: false })).toThrow(/undefined values/);
    expect(() =>
      buildConditionClauses({ $token: { columns: ["id"], op: "$gt", value: [undefined] } } as any, [], { strict: false })
    ).toThrow(/undefined values/);
    expect(() => buildConditionClauses({ a: op.in([1, undefined as any]) }, [])).toThrow(CassqlValidationError);
  });

  it("$token: undefined stays allowed", () => {
    expect(buildSelectQuery("t", { $token: undefined }, []).query).toBe("SELECT * FROM t");
  });
});

describe("4-F upd.add / upd.remove wrap a single scalar", () => {
  it("wraps scalars and class instances; keeps arrays, Sets, Maps and plain objects", () => {
    const uuid = types.Uuid.random();
    const cases: [unknown, unknown][] = [
      ["b", ["b"]],
      [uuid, [uuid]],
      [["a", "b"], ["a", "b"]],
      [new Set(["a"]), new Set(["a"])],
      [{ k: 1 }, { k: 1 }],
    ];
    for (const [input, bound] of cases) {
      expect(buildUpdateQuery("t", { s: upd.add(input) }, { id: 1 }).params[0]).toEqual(bound);
      expect(buildUpdateQuery("t", { s: upd.remove(input) }, { id: 1 }).params[0]).toEqual(bound);
    }
    expect(buildUpdateQuery("t", { s: { $add: "x" } }, { id: 1 }, { strict: false }).params[0]).toEqual(["x"]);
  });
});

describe("3.4 / 3.5 identifiers", () => {
  it("rejects a leading underscore", () => {
    expect(() => buildSelectQuery("t", { id: 1 }, ["_hidden"])).toThrow(CassqlValidationError);
    expect(() => new Model("_ks.t", mockClient() as any)).toThrow(CassqlValidationError);
  });

  it("rejects the ScyllaDB-reserved concurrency and scylla_timeuuid_list_index", () => {
    expect(() => assertValidIdentifier("concurrency", "x")).toThrow(/reserved/);
    expect(() => assertValidIdentifier("SCYLLA_TIMEUUID_LIST_INDEX", "x")).toThrow(/reserved/);
  });
});

describe("minor notes", () => {
  it("op.in / op.token arrays are frozen copies", () => {
    const src = [1, 2];
    const o = op.in(src) as { $in: number[] };
    expect(Object.isFrozen(o.$in)).toBe(true);
    src.push(3);
    expect(o.$in).toEqual([1, 2]);
    const t = op.token(["id"], "gt", [1]);
    expect(Object.isFrozen(t.columns)).toBe(true);
    expect(Object.isFrozen(t.value)).toBe(true);
  });

  it("orderBy { column: [] } throws; orderBy [] still means no ORDER BY", () => {
    expect(() => buildOrderByClause({ column: [], order: "asc" })).toThrow(/empty array/);
    expect(buildOrderByClause([])).toBe("");
  });

  it("frozen collections and tuples are accepted as equality values", () => {
    const tuple = new types.Tuple(1, "a");
    const q = buildSelectQuery("t", { fl: [1, 2], fs: new Set(["a"]), fm: new Map([["k", 1]]), tp: tuple }, []);
    expect(q.query).toBe("SELECT * FROM t WHERE fl = ? AND fs = ? AND fm = ? AND tp = ?");
    expect(q.params[3]).toBe(tuple);
  });
});
