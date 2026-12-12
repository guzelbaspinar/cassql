/**
 * Compile-time regression checks (type-checked by `npm run lint` via tsconfig.test.json).
 * The runtime assertions are trivial; the value of this file is that it must compile.
 */
import { describe, it, expect, vi } from "vitest";
import { Model, op, upd, buildSelectQuery } from "../src/index";
import type { Conditions, FindResult, UpdateFields } from "../src/index";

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
});
