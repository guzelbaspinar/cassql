import { describe, it, expect, vi } from "vitest";
import { Readable } from "node:stream";
import { types } from "cassandra-driver";
import { coerceBindValue } from "../src/util/bind";
import { describeInput, ownProps } from "../src/util/validate";
import {
  Model,
  upd,
  CassqlNotAppliedError,
  CassqlValidationError,
  redactAllParams,
  buildSelectQuery,
  buildUpdateQuery,
  buildDeleteQuery,
  DEFAULT_MAX_IN_LIST_SIZE,
} from "../src/index";

const mockClient = () => ({ execute: vi.fn().mockResolvedValue({ rows: [] }), batch: vi.fn(), stream: vi.fn() });

describe("coerceBindValue (nested collections)", () => {
  it("coerces bigint inside arrays, Sets and Maps", () => {
    const [arr] = coerceBindValue([[1n]]) as unknown[][];
    expect(arr?.[0]).toBeInstanceOf(types.Long);
    const set = coerceBindValue(new Set([2n])) as Set<unknown>;
    expect([...set][0]).toBeInstanceOf(types.Long);
    const map = coerceBindValue(new Map([[3n, 4n]])) as Map<unknown, unknown>;
    const [[k, v]] = [...map.entries()] as [unknown, unknown][];
    expect(k).toBeInstanceOf(types.Long);
    expect(v).toBeInstanceOf(types.Long);
  });
});

describe("validate helpers", () => {
  it("describeInput never throws and stays bounded", () => {
    expect(describeInput(() => 1)).toBe("[function]");
    expect(describeInput(Symbol("s"))).toBe("Symbol(s)");
    expect(describeInput(undefined)).toBe("undefined");
    expect(describeInput(5n)).toBe("5n");
    const circ: unknown[] = [];
    circ.push(circ);
    expect(describeInput(circ)).toBe("[array]");
    expect(describeInput("a\nb")).not.toContain("\n");
    expect(describeInput("a\u2028b")).toBe('"a\\u2028b"');
    expect(describeInput("x".repeat(500)).length).toBeLessThan(100);
  });

  it("ownProps ignores inherited keys and rejects non-objects", () => {
    const o = ownProps(Object.create({ inherited: true }) as Record<string, unknown>);
    expect(o.inherited).toBeUndefined();
    expect(ownProps(null)).toEqual({});
    expect(() => buildSelectQuery("t", {}, [], "x" as any)).toThrow(CassqlValidationError);
  });

  it("redactAllParams masks every value", () => {
    expect(redactAllParams(["a", 1, null])).toEqual(["[REDACTED]", "[REDACTED]", "[REDACTED]"]);
  });
});

describe("builder hardening", () => {
  it("rejects malformed delete columns and $listSetIndex operands", () => {
    expect(() => buildDeleteQuery("t", { id: 1 }, { columns: "a" as any })).toThrow(CassqlValidationError);
    expect(() => buildDeleteQuery("t", { id: 1 }, { columns: [{ column: "m" } as any] })).toThrow(CassqlValidationError);
    expect(() => buildUpdateQuery("t", { l: { $listSetIndex: 3 as any } }, { id: 1 }, { strict: false })).toThrow(CassqlValidationError);
  });

  it("maxInListSize is configurable per call and validated", () => {
    expect(DEFAULT_MAX_IN_LIST_SIZE).toBe(2000);
    expect(() => buildSelectQuery("t", { a: { $in: [1, 2, 3] } }, [], { strict: false, maxInListSize: 2 })).toThrow(CassqlValidationError);
    expect(buildSelectQuery("t", { a: { $in: [1, 2] } }, [], { strict: false, maxInListSize: 2 }).params).toEqual([1, 2]);
    expect(() => buildSelectQuery("t", {}, [], { maxInListSize: 0 })).toThrow(CassqlValidationError);
    expect(() => buildSelectQuery("t", { $token: { columns: ["id"], op: "$gt", value: [1, 2] } }, [], { strict: false, maxInListSize: 1 })).toThrow(
      CassqlValidationError
    );
  });

  it("strict mode still allows plain values, $raw-free literals and non-$ objects in updates", () => {
    expect(buildUpdateQuery("t", { m: { color: "red" } }, { id: 1 }, { strict: true }).query).toBe("UPDATE t SET m = ? WHERE id = ?");
    expect(() => buildSelectQuery("t", {}, [], { strict: "yes" as any })).toThrow(CassqlValidationError);
  });
});

describe("Model defaults", () => {
  it("validates ModelOptions", () => {
    expect(() => new Model("t", mockClient() as any, undefined, { strict: "yes" as any })).toThrow(CassqlValidationError);
    expect(() => new Model("t", mockClient() as any, undefined, { maxInListSize: -1 })).toThrow(CassqlValidationError);
  });

  it("a strict: false Model can be tightened per call", async () => {
    const client = mockClient();
    const m = new Model("t", client as any, undefined, { strict: false });
    await m.find({ a: { $gt: 1 } });
    await expect(m.find({ a: { $gt: 1 } }, [], { strict: true })).rejects.toBeInstanceOf(CassqlValidationError);
    expect(client.execute).toHaveBeenCalledOnce();
  });

  it("applies Model-level maxInListSize and lets a call override strict", async () => {
    const client = mockClient();
    const m = new Model("t", client as any, undefined, { strict: true, maxInListSize: 2 });
    await expect(m.find({ a: { $in: [1, 2, 3] } }, [], { strict: false })).rejects.toBeInstanceOf(CassqlValidationError);
    await m.find({ a: { $in: [1, 2] } }, [], { strict: false });
    expect(client.execute.mock.calls[0]?.[0]).toBe("SELECT * FROM t WHERE a IN (?, ?)");
    await m.find({ a: { $in: [1, 2, 3] } }, [], { strict: false, maxInListSize: 3 });
    expect(client.execute).toHaveBeenCalledTimes(2);
  });

  it("autoPage within maxRows returns every row", async () => {
    const client = mockClient();
    client.execute
      .mockResolvedValueOnce({ rows: [{ id: 1 }], pageState: "p1" })
      .mockResolvedValueOnce({ rows: [{ id: 2 }] });
    const rows = await new Model("t", client as any).find({}, [], { autoPage: true, maxRows: 5 });
    expect(rows).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it("logs the raw driver error when no redactor is configured", async () => {
    const client = mockClient();
    const driverErr = new Error("boom");
    client.execute.mockRejectedValue(driverErr);
    const error = vi.fn();
    const err = await new Model("t", client as any, { info() {}, warn() {}, error }).raw("SELECT 1").catch((e) => e);
    expect(err.message).toBe("Cassandra query failed: boom");
    expect(error.mock.calls[0]?.[1]).toMatchObject({ error: driverErr });
  });
});

describe("exec option validation (consistency / readTimeout / isIdempotent / pageState)", () => {
  it("accepts driver values and forwards them", async () => {
    const client = mockClient();
    const pageState = Buffer.from("00ff", "hex");
    await new Model("t", client as any).find({}, [], {
      consistency: types.consistencies.localQuorum,
      readTimeout: 5000,
      isIdempotent: true,
      pageState: "00ff",
    });
    expect(client.execute.mock.calls[0]?.[2]).toMatchObject({
      consistency: types.consistencies.localQuorum,
      readTimeout: 5000,
      isIdempotent: true,
      pageState: "00ff",
    });
    await new Model("t", client as any).findPage({}, [], { pageState });
    expect(client.execute.mock.calls[1]?.[2]).toMatchObject({ pageState });
  });

  it("rejects values a request could inject before anything reaches the driver", async () => {
    const client = mockClient();
    const m = new Model("t", client as any);
    for (const bad of [
      { consistency: "ALL" },
      { consistency: 99 },
      { readTimeout: 0 },
      { readTimeout: "5000" },
      { isIdempotent: "true" },
      { pageState: "not-hex" },
      { pageState: "abc" },
      { pageState: 5 },
    ]) {
      await expect(m.find({}, [], bad as any), JSON.stringify(bad)).rejects.toBeInstanceOf(CassqlValidationError);
    }
    await expect(m.stream({}, [], () => {}, undefined, { consistency: "ONE" as any })).rejects.toBeInstanceOf(
      CassqlValidationError
    );
    const stmt = m.buildInsert({ id: 1 });
    await expect(Model.batchExecute(client as any, [stmt], { consistency: -1 as any })).rejects.toBeInstanceOf(
      CassqlValidationError
    );
    expect(client.execute).not.toHaveBeenCalled();
    expect(client.stream).not.toHaveBeenCalled();
    expect(client.batch).not.toHaveBeenCalled();
  });

  it("stream forwards a valid consistency", async () => {
    const client = mockClient();
    client.stream.mockReturnValue(Readable.from([]));
    await new Model("t", client as any).stream({}, [], () => {}, undefined, { consistency: types.consistencies.one });
    expect(client.stream.mock.calls[0]?.[2]).toMatchObject({ consistency: types.consistencies.one });
  });
});

describe("remaining branches", () => {
  it("insertOrThrow resolves when the LWT applies and throws when it does not", async () => {
    const client = mockClient();
    const m = new Model("t", client as any);
    client.execute.mockResolvedValueOnce({ rows: [{ "[applied]": true }] });
    await expect(m.insertOrThrow({ id: 1 }, { ifNotExists: true })).resolves.toBeUndefined();
    client.execute.mockResolvedValueOnce({ rows: [{ "[applied]": false, id: 1 }] });
    await expect(m.insertOrThrow({ id: 1 }, { ifNotExists: true })).rejects.toBeInstanceOf(CassqlNotAppliedError);
  });

  it("autoPage tolerates empty / row-less pages", async () => {
    const client = mockClient();
    client.execute
      .mockResolvedValueOnce({ rows: [], pageState: "aa" })
      .mockResolvedValueOnce(undefined);
    expect(await new Model("t", client as any).find({}, [], { autoPage: true })).toEqual([]);
  });

  it("list append/prepend wrap only scalars", () => {
    const nullProto = Object.assign(Object.create(null), { a: 1 });
    expect(buildUpdateQuery("t", { l: upd.append(null) }, { id: 1 }).params[0]).toBeNull();
    expect(buildUpdateQuery("t", { l: upd.append(new Set([1])) }, { id: 1 }).params[0]).toEqual(new Set([1]));
    expect(buildUpdateQuery("t", { l: upd.prepend(new Map([[1, 2]])) }, { id: 1 }).params[0]).toEqual(new Map([[1, 2]]));
    expect(buildUpdateQuery("t", { l: upd.append(nullProto) }, { id: 1 }).params[0]).toBe(nullProto);
    expect(buildUpdateQuery("t", { l: upd.append({ a: 1 }) }, { id: 1 }).params[0]).toEqual({ a: 1 });
    expect(buildUpdateQuery("t", { l: upd.append(new Date(0)) }, { id: 1 }).params[0]).toEqual([new Date(0)]);
  });
});
