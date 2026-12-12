import { describe, it, expect, vi, beforeEach } from "vitest";
import { Readable } from "node:stream";
import { Model } from "../src/model";
import { CassqlExecutionError, CassqlNotAppliedError, CassqlValidationError } from "../src/util/errors";

function makeMockClient() {
  return {
    execute: vi.fn(),
    batch: vi.fn(),
    stream: vi.fn(),
  };
}

describe("Model", () => {
  let client: ReturnType<typeof makeMockClient>;
  let model: Model;

  beforeEach(() => {
    client = makeMockClient();
    model = new Model("market.stocks", client as any);
  });

  it("uses default logger when none is provided", async () => {
    const defaultModel = new Model("market.stocks", client as any);
    client.execute.mockRejectedValue(new Error("fail"));
    await expect(defaultModel.find({ id: 1 }, [])).rejects.toBeInstanceOf(CassqlExecutionError);
  });

  it("rejects an invalid table name at construction time", () => {
    expect(() => new Model("stocks; DROP TABLE x", client as any)).toThrow(CassqlValidationError);
  });

  it("find() executes a prepared query and returns rows", async () => {
    client.execute.mockResolvedValue({ rows: [{ symbol: "GARAN" }] });
    const rows = await model.find({ symbol: "GARAN" }, ["symbol"]);
    expect(rows).toEqual([{ symbol: "GARAN" }]);
    expect(client.execute).toHaveBeenCalledWith(
      "SELECT symbol FROM market.stocks WHERE symbol = ?",
      ["GARAN"],
      expect.objectContaining({ prepare: true })
    );
  });

  it("find() returns [] when the driver returns no rows", async () => {
    client.execute.mockResolvedValue({});
    const rows = await model.find({}, []);
    expect(rows).toEqual([]);
  });

  it("findOne() applies LIMIT 1 and returns a single row or null", async () => {
    client.execute.mockResolvedValue({ rows: [{ id: 1 }] });
    const row = await model.findOne({ id: 1 });
    expect(row).toEqual({ id: 1 });
    expect(client.execute.mock.calls[0][0]).toBe("SELECT * FROM market.stocks WHERE id = ? LIMIT ?");
    expect(client.execute.mock.calls[0][1]).toEqual([1, 1]);

    client.execute.mockResolvedValue({ rows: [] });
    expect(await model.findOne({ id: 999 })).toBeNull();
  });

  it("count() parses COUNT(*) result", async () => {
    client.execute.mockResolvedValue({ rows: [{ count: 42 }] });
    expect(await model.count({})).toBe(42);
  });

  it("count() returns 0 when count is missing", async () => {
    client.execute.mockResolvedValue({ rows: [{}] });
    expect(await model.count({})).toBe(0);
    client.execute.mockResolvedValue({ rows: [] });
    expect(await model.count({})).toBe(0);
  });

  it("count() coerces numeric driver Long values", async () => {
    client.execute.mockResolvedValue({ rows: [{ count: 7n as unknown as number }] });
    expect(await model.count({})).toBe(7);
  });

  it("findPage() returns rows and pageState", async () => {
    client.execute.mockResolvedValue({ rows: [{ id: 1 }], pageState: "abc" });
    const page = await model.findPage({}, [], { fetchSize: 10 });
    expect(page).toEqual({ rows: [{ id: 1 }], pageState: "abc" });
  });

  it("findPage() coalesces missing rows to an empty array", async () => {
    client.execute.mockResolvedValue({ pageState: "next" });
    expect(await model.findPage({}, [])).toEqual({ rows: [], pageState: "next" });
  });

  it("find() with autoPage fetches until pageState is exhausted", async () => {
    client.execute
      .mockResolvedValueOnce({ rows: [{ id: 1 }], pageState: "p2" })
      .mockResolvedValueOnce({ rows: [{ id: 2 }] });
    const rows = await model.find({}, ["id"], { fetchSize: 1, autoPage: true });
    expect(rows).toEqual([{ id: 1 }, { id: 2 }]);
    expect(client.execute).toHaveBeenCalledTimes(2);
    expect(client.execute.mock.calls[1][2]).toMatchObject({ pageState: "p2" });
  });

  it("insert() coerces bigint bind values to Long", async () => {
    const { types } = await import("cassandra-driver");
    client.execute.mockResolvedValue({});
    await model.insert({ id: 1, big: 9007199254740993n });
    const passedParams = client.execute.mock.calls[0][1] as unknown[];
    expect(passedParams[1]).toBeInstanceOf(types.Long);
    expect(String(passedParams[1])).toBe("9007199254740993");
  });

  it("insert() performs a plain insert", async () => {
    client.execute.mockResolvedValue({});
    const result = await model.insert({ symbol: "GARAN", price: 1 });
    expect(result).toEqual({ applied: true });
    expect(client.execute).toHaveBeenCalledWith(
      "INSERT INTO market.stocks (symbol, price) VALUES (?, ?)",
      ["GARAN", 1],
      expect.objectContaining({ prepare: true })
    );
  });

  it("insert() with ifNotExists reports applied=false and existing row on conflict", async () => {
    client.execute.mockResolvedValue({ rows: [{ "[applied]": false, symbol: "GARAN" }] });
    const result = await model.insert({ symbol: "GARAN" }, { ifNotExists: true });
    expect(result.applied).toBe(false);
    expect(result.existing).toEqual({ "[applied]": false, symbol: "GARAN" });
  });

  it("insert() with ifNotExists reports applied=true when row is applied", async () => {
    client.execute.mockResolvedValue({ rows: [{ "[applied]": true }] });
    const result = await model.insert({ symbol: "GARAN" }, { ifNotExists: true });
    expect(result).toEqual({ applied: true });
  });

  it("insertOrThrow() throws CassqlNotAppliedError when the LWT is not applied", async () => {
    client.execute.mockResolvedValue({ rows: [{ "[applied]": false }] });
    await expect(model.insertOrThrow({ symbol: "GARAN" }, { ifNotExists: true })).rejects.toBeInstanceOf(CassqlNotAppliedError);
  });

  it("update() runs and reports LWT outcome", async () => {
    client.execute.mockResolvedValue({ rows: [{ "[applied]": true }] });
    const result = await model.update({ price: 1 }, { id: 1 }, { ifExists: true });
    expect(result.applied).toBe(true);
  });

  it("update() LWT without result row defaults to applied", async () => {
    client.execute.mockResolvedValue({});
    expect(await model.update({ v: 1 }, { id: 1 }, { ifExists: true })).toEqual({ applied: true });
  });

  it("update() with column IF reports not applied", async () => {
    client.execute.mockResolvedValue({ rows: [{ "[applied]": false, v: 0 }] });
    const result = await model.update({ v: 1 }, { id: 1 }, { if: { v: 0 } });
    expect(result.applied).toBe(false);
    expect(result.existing).toEqual({ "[applied]": false, v: 0 });
  });

  it("delete() runs a delete", async () => {
    client.execute.mockResolvedValue({});
    const result = await model.delete({ id: 1 });
    expect(result).toEqual({ applied: true });
    expect(client.execute).toHaveBeenCalledWith("DELETE FROM market.stocks WHERE id = ?", [1], expect.objectContaining({ prepare: true }));
  });

  it("delete() with IF EXISTS reports LWT outcome", async () => {
    client.execute.mockResolvedValue({ rows: [{ "[applied]": false }] });
    const result = await model.delete({ id: 1 }, { ifExists: true });
    expect(result.applied).toBe(false);
  });

  it("delete() LWT without result row defaults to applied", async () => {
    client.execute.mockResolvedValue({ rows: undefined });
    expect(await model.delete({ id: 1 }, { if: { v: 1 } })).toEqual({ applied: true });
  });

  it("wraps driver execution errors in CassqlExecutionError with query/params context", async () => {
    client.execute.mockRejectedValue(new Error("boom"));
    await expect(model.find({ id: 1 }, [])).rejects.toMatchObject({
      constructor: CassqlExecutionError,
      query: expect.stringContaining("SELECT"),
      params: [1],
    });
  });

  it("logs execute errors when logger is provided", async () => {
    const errorSpy = vi.fn();
    const loggedModel = new Model("market.stocks", client as any, { info: vi.fn(), warn: vi.fn(), error: errorSpy });
    client.execute.mockRejectedValue(new Error("boom"));
    await expect(loggedModel.find({ id: 1 }, [])).rejects.toBeInstanceOf(CassqlExecutionError);
    expect(errorSpy).toHaveBeenCalled();
  });

  it("redacts logged params via redactParams while the thrown error keeps raw params", async () => {
    const errorSpy = vi.fn();
    const redactedModel = new Model(
      "market.stocks",
      client as any,
      { info: vi.fn(), warn: vi.fn(), error: errorSpy },
      { redactParams: () => ["***"] }
    );
    client.execute.mockRejectedValue(new Error("boom"));
    const promise = redactedModel.find({ id: "super-secret" as any }, []);
    await expect(promise).rejects.toMatchObject({ params: ["super-secret"] });
    expect(errorSpy).toHaveBeenCalledWith("cassql execute error", expect.objectContaining({ params: ["***"] }));
  });

  it("stream() rejects when onEnd fails", async () => {
    client.stream.mockReturnValue(Readable.from([]));
    const promise = model.stream({}, [], () => {}, () => Promise.reject(new Error("end fail")));
    await expect(promise).rejects.toThrow("end fail");
  });

  it("stream() pipes rows through onRead and resolves onEnd", async () => {
    client.stream.mockReturnValue(Readable.from([{ symbol: "GARAN" }]));
    const rows: unknown[] = [];
    const onEnd = vi.fn();
    await model.stream({ symbol: "GARAN" }, [], (row) => {
      rows.push(row);
    }, onEnd);
    expect(rows).toEqual([{ symbol: "GARAN" }]);
    expect(onEnd).toHaveBeenCalledOnce();
    expect(client.stream).toHaveBeenCalledWith(
      "SELECT * FROM market.stocks WHERE symbol = ?",
      ["GARAN"],
      expect.objectContaining({ prepare: true, autoPage: true })
    );
  });

  it("stream() awaits each async onRead before reading the next row and before onEnd", async () => {
    client.stream.mockReturnValue(Readable.from([{ id: 1 }, { id: 2 }]));
    const order: string[] = [];
    await model.stream(
      {},
      [],
      async (row) => {
        order.push(`start ${row.id}`);
        await new Promise((r) => setTimeout(r, 10));
        order.push(`end ${row.id}`);
      },
      () => {
        order.push("onEnd");
      },
      { autoPage: false }
    );
    expect(order).toEqual(["start 1", "end 1", "start 2", "end 2", "onEnd"]);
    expect(client.stream.mock.calls[0][2]).toMatchObject({ autoPage: false });
  });

  it("stream() rejects when onRead is not a function", async () => {
    await expect(model.stream({}, [], null as any)).rejects.toBeInstanceOf(CassqlValidationError);
  });

  it("stream() returns a rejected Promise (not a synchronous throw) when query building fails", () => {
    let threwSynchronously = false;
    let result: Promise<void> | undefined;
    try {
      result = model.stream({}, ["bad name"], () => {});
    } catch {
      threwSynchronously = true;
    }
    expect(threwSynchronously).toBe(false);
    expect(result).toBeInstanceOf(Promise);
    return expect(result).rejects.toBeInstanceOf(CassqlValidationError);
  });

  it("stream() rejects with CassqlExecutionError on driver error and logs once", async () => {
    const fakeStream = new Readable({ objectMode: true, read() {} });
    client.stream.mockReturnValue(fakeStream);
    const errorSpy = vi.fn();
    const loggedModel = new Model("market.stocks", client as any, { info: vi.fn(), warn: vi.fn(), error: errorSpy });

    const promise = loggedModel.stream({}, [], () => {}, () => {});
    await Promise.resolve();
    fakeStream.destroy(new Error("stream fail"));
    await expect(promise).rejects.toBeInstanceOf(CassqlExecutionError);
    expect(errorSpy).toHaveBeenCalledOnce();
  });

  it("stream() rejects with the onRead error itself, destroys the stream and does not log it", async () => {
    const fakeStream = Readable.from([{ id: 1 }, { id: 2 }]);
    client.stream.mockReturnValue(fakeStream);
    const errorSpy = vi.fn();
    const loggedModel = new Model("market.stocks", client as any, { info: vi.fn(), warn: vi.fn(), error: errorSpy });
    const readErr = new Error("read fail");

    await expect(loggedModel.stream({}, [], () => Promise.reject(readErr))).rejects.toBe(readErr);
    expect(fakeStream.destroyed).toBe(true);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("stream() validates autoPage / fetchSize types", async () => {
    await expect(model.stream({}, [], () => {}, undefined, { autoPage: "yes" as any })).rejects.toBeInstanceOf(
      CassqlValidationError
    );
    await expect(model.stream({}, [], () => {}, undefined, { fetchSize: 0 })).rejects.toBeInstanceOf(CassqlValidationError);
    expect(client.stream).not.toHaveBeenCalled();
  });

  it("Model.batchExecute() sends combined statements through client.batch", async () => {
    client.batch.mockResolvedValue({});
    const insertStmt = model.buildInsert({ id: 1 });
    const updateStmt = model.buildUpdate({ v: 2 }, { id: 1 });
    await Model.batchExecute(client as any, [insertStmt, updateStmt]);
    expect(client.batch).toHaveBeenCalledWith(
      [
        { query: insertStmt.query, params: insertStmt.params },
        { query: updateStmt.query, params: updateStmt.params },
      ],
      expect.objectContaining({ prepare: true, logged: true })
    );
  });

  it("Model.batchExecute() supports unlogged batches and validates input", async () => {
    await expect(Model.batchExecute(client as any, [])).rejects.toBeInstanceOf(CassqlValidationError);
    client.batch.mockResolvedValue({});
    const stmt = model.buildInsert({ id: 1 });
    await Model.batchExecute(client as any, [stmt], { type: "unlogged" });
    expect(client.batch).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ logged: false }));
  });

  it("Model.batchExecute() sends logged:false for counter batches, logged:true by default", async () => {
    client.batch.mockResolvedValue({});
    const stmt = model.buildInsert({ id: 1 });
    await Model.batchExecute(client as any, [stmt], { type: "counter" });
    expect(client.batch).toHaveBeenLastCalledWith(expect.any(Array), expect.objectContaining({ logged: false }));
    await Model.batchExecute(client as any, [stmt]);
    expect(client.batch).toHaveBeenLastCalledWith(expect.any(Array), expect.objectContaining({ logged: true }));
  });

  it("Model.batchExecute() with default logger on failure", async () => {
    client.batch.mockRejectedValue(new Error("batch fail"));
    const stmt = model.buildInsert({ id: 1 });
    await expect(Model.batchExecute(client as any, [stmt])).rejects.toBeInstanceOf(CassqlExecutionError);
  });

  it("Model.batchExecute() wraps batch errors", async () => {
    const errorSpy = vi.fn();
    client.batch.mockRejectedValue(new Error("batch boom"));
    const stmt = model.buildInsert({ id: 1 });
    await expect(Model.batchExecute(client as any, [stmt], {}, { info: vi.fn(), warn: vi.fn(), error: errorSpy })).rejects.toBeInstanceOf(
      CassqlExecutionError
    );
    expect(errorSpy).toHaveBeenCalled();
  });

  it("Model.buildBatch() returns combined statement", () => {
    const stmt = model.buildInsert({ id: 1 });
    const batch = Model.buildBatch([stmt], { type: "unlogged" });
    expect(batch.query).toContain("BEGIN UNLOGGED BATCH");
  });

  it("model.buildDelete() returns a delete statement", () => {
    const stmt = model.buildDelete({ id: 1 });
    expect(stmt.query).toBe("DELETE FROM market.stocks WHERE id = ?");
  });

  it("raw() executes an arbitrary query with bound params", async () => {
    client.execute.mockResolvedValue({ rows: [{ ok: 1 }] });
    const rows = await model.raw("SELECT release_version FROM system.local WHERE key = ?", ["local"]);
    expect(rows).toEqual([{ ok: 1 }]);
  });

  it("raw() returns [] when driver omits rows", async () => {
    client.execute.mockResolvedValue({});
    expect(await model.raw("SELECT 1")).toEqual([]);
  });

  it("insert() ifNotExists without result row defaults to applied", async () => {
    client.execute.mockResolvedValue({});
    expect(await model.insert({ id: 1 }, { ifNotExists: true })).toEqual({ applied: true });
  });

  it("stream() uses default onEnd when omitted", async () => {
    client.stream.mockReturnValue(Readable.from([]));
    await model.stream({}, [], () => {});
  });
});
