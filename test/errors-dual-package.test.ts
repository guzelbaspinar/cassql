import { describe, it, expect } from "vitest";
import * as a from "../src/util/errors";

describe("cross-copy instanceof (dual package / duplicate installs)", () => {
  it("errors from another copy of the module match by kind, not by prototype", async () => {
    // A query string makes Vite load a second, independent instance of the same module.
    const b = (await import("../src/util/errors?second-copy")) as typeof a;
    expect(b.CassqlValidationError).not.toBe(a.CassqlValidationError);

    const fromOtherCopy = new b.CassqlValidationError("x");
    expect(fromOtherCopy instanceof a.CassqlValidationError).toBe(true);
    expect(fromOtherCopy instanceof a.CassqlError).toBe(true);
    expect(fromOtherCopy instanceof a.CassqlUnsupportedError).toBe(false);
    expect(fromOtherCopy instanceof a.CassqlExecutionError).toBe(false);

    const exec = new b.CassqlExecutionError("boom", "SELECT 1", [], new Error("c"));
    expect(exec instanceof a.CassqlExecutionError).toBe(true);
    expect(exec instanceof a.CassqlValidationError).toBe(false);
    expect(new b.CassqlNotAppliedError("n") instanceof a.CassqlNotAppliedError).toBe(true);
  });

  it("keeps normal semantics and is not fooled by unrelated values", () => {
    const e = new a.CassqlUnsupportedError("u");
    expect(e).toBeInstanceOf(a.CassqlUnsupportedError);
    expect(e).toBeInstanceOf(a.CassqlError);
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe("CassqlUnsupportedError");
    expect(Object.keys(e)).toEqual(["name"]); // the kinds marker is non-enumerable
    expect(JSON.stringify(e)).toBe(JSON.stringify({ name: "CassqlUnsupportedError" }));
    expect(new Error("x") instanceof a.CassqlError).toBe(false);
    expect(null instanceof a.CassqlError).toBe(false);
    expect(({ name: "CassqlValidationError" } as unknown) instanceof a.CassqlValidationError).toBe(false);
    expect(JSON.parse('{"kinds":["CassqlValidationError"]}') instanceof a.CassqlValidationError).toBe(false);
  });

  it("user subclasses without their own kind still match their Cassql base class", () => {
    class AppError extends a.CassqlValidationError {}
    const e = new AppError("app");
    expect(e).toBeInstanceOf(AppError);
    expect(e).toBeInstanceOf(a.CassqlValidationError);
    expect(e.name).toBe("AppError");
  });

  it("a plain parent error is NOT an instance of a user subclass, and siblings do not match", async () => {
    class AppError extends a.CassqlValidationError {}
    class OtherAppError extends a.CassqlValidationError {}
    expect(new a.CassqlValidationError("lib") instanceof AppError).toBe(false);
    expect(new OtherAppError("o") instanceof AppError).toBe(false);
    const b = (await import("../src/util/errors?second-copy")) as typeof a;
    expect(new b.CassqlValidationError("other copy") instanceof AppError).toBe(false);
  });
});
