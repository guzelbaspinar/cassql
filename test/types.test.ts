/**
 * Compile-time regression checks (type-checked by `npm run lint` via tsconfig.test.json).
 * The runtime assertions are trivial; the value of this file is that it must compile.
 */
import { describe, it, expect, vi } from "vitest";
import { Readable } from "node:stream";
import { types } from "cassandra-driver";
import { Model, op, upd, buildSelectQuery } from "../src/index";
import type { BatchResult, Conditions, FindResult, StreamResult, UpdateFields } from "../src/index";

// Row types declared as `interface` have no implicit index signature; they must still work.
interface StockRow {
  symbol: string;
  price?: number;
}

describe("public types", () => {
  it("accepts interface row types and trusted helpers in Conditions / UpdateFields", async () => {
    const client = { execute: vi.fn().mockResolvedValue({ rows: [{ symbol: "A" }] }), batch: vi.fn(), stream: vi.fn() };
    const Stock = new Model<StockRow>("market.stocks", client as any);

    const rows: StockRow[] = await Stock.find({ symbol: "A", price: op.gte(1) });
    const one: StockRow | null = await Stock.findOne({ symbol: "A" });
    const page: FindResult<StockRow> = await Stock.findPage({ $token: op.token(["symbol"], "gt", ["A"]) });

    const conditions: Conditions = { price: op.range({ gte: 1, lte: 2 }), $token: op.token(["symbol"], "gte", ["A"]) };
    const fields: UpdateFields = { tags: upd.append("x"), hits: upd.inc(1) };

    expect(rows[0]?.symbol).toBe("A");
    expect(one?.symbol).toBe("A");
    expect(page.rows).toHaveLength(1);
    expect(buildSelectQuery("t", conditions, []).query).toContain("TOKEN(symbol) >= TOKEN(?)");
    expect(Object.keys(fields)).toEqual(["tags", "hits"]);
  });

  it("types stream rows as T, returns StreamResult / BatchResult, accepts frozen collections and tuples", async () => {
    const client = {
      execute: vi.fn(),
      batch: vi.fn().mockResolvedValue(undefined),
      stream: vi.fn().mockReturnValue(Readable.from([{ symbol: "A" }])),
    };
    const Stock = new Model<StockRow>("market.stocks", client as any);
    const symbols: string[] = [];
    const r: StreamResult = await Stock.stream({}, [], (row) => void symbols.push(row.symbol));
    const b: BatchResult = await Model.batchExecute(client as any, [Stock.buildInsert({ symbol: "A" })]);

    const frozen: Conditions = {
      fl: [1, 2],
      fs: new Set(["a"]),
      fm: new Map([["k", 1]]),
      tp: new types.Tuple(1, "a"),
      ro: Object.freeze(["x"]) as readonly string[],
    };

    expect(symbols).toEqual(["A"]);
    expect(r).toEqual({});
    expect(b.applied).toBe(true);
    expect(Object.keys(frozen)).toHaveLength(5);
  });
});
