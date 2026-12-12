/**
 * SEC-08 — `autoPage: true` accumulates an unbounded number of rows in memory.
 *
 * model.ts execute() loops `for (;;)` following `pageState` and pushes every row into one
 * array. There is no row cap, so `find({}, [], { autoPage: true })` on a large table (or
 * with `conditions: {}` supplied by a client) can exhaust process memory.
 *
 * Proposed fix (minor, opt-in): a `maxRows` exec option; when the accumulated row count
 * would exceed it, stop and reject with `CassqlValidationError` (never return a silently
 * truncated result). Document that autoPage without `limit`/`maxRows` is unbounded.
 *
 * Regression tests: they failed on cassql 1.0.0 and pass since 2.0.0.
 */
import { describe, it, expect } from "vitest";
import { Model, CassqlValidationError } from "../../src/index";
import { mockClient } from "./helpers";

function pagedClient(pages: number) {
  const client = mockClient();
  let n = 0;
  client.execute.mockImplementation(async () => {
    n++;
    return { rows: [{ id: n }], pageState: n < pages ? `p${n}` : undefined };
  });
  return client;
}

describe("SEC-08 autoPage row cap", () => {
  it("SEC-08a find({autoPage, maxRows}) rejects once maxRows is exceeded", async () => {
    const client = pagedClient(5);
    await expect(
      new Model("t", client as any).find({}, [], { autoPage: true, fetchSize: 1, maxRows: 2 } as any)
    ).rejects.toBeInstanceOf(CassqlValidationError);
    expect(client.execute.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it("SEC-08b raw({autoPage, maxRows}) rejects once maxRows is exceeded", async () => {
    const client = pagedClient(5);
    await expect(
      new Model("t", client as any).raw("SELECT * FROM t", [], { autoPage: true, fetchSize: 1, maxRows: 2 } as any)
    ).rejects.toBeInstanceOf(CassqlValidationError);
  });
});
