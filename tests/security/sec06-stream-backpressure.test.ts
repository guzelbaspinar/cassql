/**
 * SEC-06 — `stream()` has no backpressure and does not stop on callback failure.
 *
 * model.ts `readable` handler drains every buffered row and calls `onRead` for each
 * without awaiting; every returned promise is kept in `inFlight` until `end`.
 *   - an async `onRead` runs N-way concurrent (N = rows buffered, i.e. up to fetchSize,
 *     then the next page is fetched immediately),
 *   - `inFlight` grows with the full result size — contradicting the README promise
 *     "Process rows one at a time without buffering the full result set",
 *   - when `onRead` rejects the stream is not destroyed (paging continues), the error is
 *     re-emitted once per failing row (one log line each) and is reported as
 *     "Cassandra stream error" with the raw bound params attached.
 *
 * A real object-mode Readable (like the driver's ResultStream) is used so the test does
 * not depend on the implementation strategy (readable+pause or for-await).
 *
 * Proposed fix (minor — changes concurrency semantics): consume with
 * `for await (const row of stream) await onRead(row)`; on callback error `stream.destroy()`
 * and reject with the callback's own error (not a CassqlExecutionError).
 *
 * Regression tests: they failed on cassql 1.0.0 and pass since 2.0.0.
 */
import { describe, it, expect } from "vitest";
import { Readable } from "node:stream";
import { Model } from "../../src/index";
import { mockClient, spyLogger } from "./helpers";

const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i }));

describe("SEC-06 stream backpressure", () => {
  it("SEC-06a onRead is invoked one row at a time (max concurrency 1)", async () => {
    const client = mockClient();
    client.stream.mockReturnValue(Readable.from(rows(5)));
    let active = 0;
    let maxActive = 0;
    await new Model("t", client as any).stream({}, [], async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
    });
    expect(maxActive).toBe(1);
  });

  it("SEC-06b a failing onRead stops paging, logs once and rejects with the callback error", async () => {
    const client = mockClient();
    let pulled = 0;
    const s = Readable.from(
      (function* () {
        for (let i = 0; i < 1000; i++) {
          pulled++;
          yield { id: i };
        }
      })()
    );
    client.stream.mockReturnValue(s);
    const logger = spyLogger();
    const boom = new Error("onRead failed");

    const err = await new Model("t", client as any, logger)
      .stream({ secret: "x" }, [], async () => {
        throw boom;
      })
      .catch((e) => e);
    await new Promise((r) => setTimeout(r, 50)); // give a non-stopped stream time to keep pulling

    expect(err).toBe(boom);
    expect(pulled).toBeLessThan(100); // today: all 1000 rows are pulled after the failure
    expect(s.destroyed).toBe(true);
    expect(logger.error.mock.calls.length).toBeLessThanOrEqual(1);
  });
});
