/**
 * SEC-07 — Batch type / timestamp handled inconsistently between buildBatch and batchExecute.
 *
 *  - `batchExecute` sends `logged: options.type === undefined || options.type === "logged"`,
 *    so any other string ("LOGGED", "Logged", "atomic", typos) silently becomes an
 *    UNLOGGED batch — cross-partition atomicity is lost without any error. `buildBatchQuery`
 *    maps the same unknown value to a LOGGED `BEGIN BATCH`.
 *  - `batchExecute` accepts `options.using.timestamp` (BatchOptions) but never forwards it
 *    to `client.batch`, so `USING TIMESTAMP` is silently dropped (it only appears in the
 *    error-message query string).
 *
 * Proposed fix (patch — types already restrict `type`): validate `type` against the three
 * allowed values in both functions; forward `using.timestamp` as the driver's
 * `timestamp` query option (validated as in SEC-04).
 *
 * Regression tests: they failed on cassql 1.0.0 and pass since 2.0.0.
 */
import { describe, it, expect } from "vitest";
import { Model, CassqlValidationError, buildBatchQuery } from "../../src/index";
import { mockClient } from "./helpers";

const stmt = () => new Model("t", mockClient() as any).buildInsert({ id: 1 });

describe("SEC-07 batch options", () => {
  it('SEC-07a batchExecute rejects unknown type values (e.g. "LOGGED") instead of downgrading to UNLOGGED', async () => {
    const client = mockClient();
    for (const type of ["LOGGED", "Logged", "atomic", ""]) {
      await expect(Model.batchExecute(client as any, [stmt()], { type: type as any })).rejects.toBeInstanceOf(
        CassqlValidationError
      );
    }
    expect(client.batch).not.toHaveBeenCalled();
  });

  it("SEC-07b buildBatchQuery rejects unknown type values", () => {
    expect(() => buildBatchQuery([stmt()], { type: "Unlogged" as any })).toThrow(CassqlValidationError);
  });

  it("SEC-07c batchExecute forwards using.timestamp to the driver", async () => {
    const client = mockClient();
    await Model.batchExecute(client as any, [stmt()], { using: { timestamp: 1_700_000_000_000_000n } });
    const opts = client.batch.mock.calls[0]![1];
    expect(opts.timestamp).toBeDefined();
    expect(String(opts.timestamp)).toBe("1700000000000000");
  });
});
