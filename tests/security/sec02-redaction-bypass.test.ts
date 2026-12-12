/**
 * SEC-02 — `redactParams` is bypassed by driver error messages.
 *
 * cassandra-driver's encoder throws e.g. `TypeError: Expected Number, obtained 'hunter2'`
 * (lib/encoder.js, util.inspect(value)). cassql
 *   - copies that message into `CassqlExecutionError.message` (model.ts execute catch), and
 *   - passes the raw driver `error` object to `logger.error` next to the redacted params
 *     (execute, stream and batchExecute paths).
 * So the bound value reaches logs / error trackers even when `redactParams` is configured.
 *
 * The error is produced with the real driver Encoder so the message format is authentic.
 *
 * Proposed fix (patch): when a redactor is configured, log only `{ name, code }` of the
 * driver error (or a message passed through a message redactor), and do not interpolate
 * `cause.message` into `CassqlExecutionError.message` (keep it on `.cause`, documented
 * like `.params`).
 *
 * Regression tests: they failed on cassql 1.0.0 and pass since 2.0.0.
 */
import { describe, it, expect } from "vitest";
import { Readable } from "node:stream";
import { types } from "cassandra-driver";
// Internal (untyped) driver module, used only to produce an authentic encoder error message.
// @ts-expect-error -- no type declarations for cassandra-driver/lib/encoder.js
import Encoder from "cassandra-driver/lib/encoder.js";
import { Model, CassqlExecutionError } from "../../src/index";
import { mockClient, spyLogger, dumpLoggerCalls } from "./helpers";

const SECRET = "hunter2-S3CRET";
const redactParams = (p: unknown[]) => p.map(() => "***");

function realDriverEncodingError(value: unknown): Error {
  const enc = new (Encoder as any)(4, { encoding: {} });
  try {
    enc.encode(value, types.dataTypes.int);
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected the driver encoder to throw");
}

describe("SEC-02 redaction bypass through driver error messages", () => {
  it("sanity: the real driver error message contains the bound value", () => {
    expect(realDriverEncodingError(SECRET).message).toContain(SECRET);
  });

  it("SEC-02a execute(): neither the log nor CassqlExecutionError.message contains the secret", async () => {
    const client = mockClient();
    client.execute.mockRejectedValue(realDriverEncodingError(SECRET));
    const logger = spyLogger();
    const Users = new Model("users", client as any, logger, { redactParams });

    const err = await Users.update({ age: SECRET as any }, { id: 1 }).catch((e) => e);
    expect(err).toBeInstanceOf(CassqlExecutionError);
    expect(err.params).toContain(SECRET); // documented: raw params stay on the error object
    expect(err.message).not.toContain(SECRET);
    expect(dumpLoggerCalls(logger.error)).not.toContain(SECRET);
  });

  it("SEC-02b batchExecute(): the batch failure log does not contain the secret", async () => {
    const client = mockClient();
    client.batch.mockRejectedValue(realDriverEncodingError(SECRET));
    const logger = spyLogger();
    const stmt = new Model("users", client as any).buildUpdate({ age: SECRET as any }, { id: 1 });

    await expect(Model.batchExecute(client as any, [stmt], {}, logger, redactParams)).rejects.toBeInstanceOf(
      CassqlExecutionError
    );
    expect(dumpLoggerCalls(logger.error)).not.toContain(SECRET);
  });

  it("SEC-02c stream(): the stream failure log does not contain the secret", async () => {
    const client = mockClient();
    const s = new Readable({ objectMode: true, read() {} });
    client.stream.mockReturnValue(s);
    const logger = spyLogger();
    const Users = new Model("users", client as any, logger, { redactParams });

    const p = Users.stream({ age: SECRET as any }, [], () => {});
    await Promise.resolve();
    s.emit("error", realDriverEncodingError(SECRET));
    await expect(p).rejects.toBeInstanceOf(CassqlExecutionError);
    expect(dumpLoggerCalls(logger.error)).not.toContain(SECRET);
  });
});
