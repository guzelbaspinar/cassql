import { vi } from "vitest";
import { inspect } from "node:util";
import type { Logger } from "../../src/index";

/** Simulates an attacker-controlled JSON body (req.body / req.query after JSON parsing). */
export const attacker = <T = any>(json: string): T => JSON.parse(json);

export function mockClient() {
  return {
    execute: vi.fn().mockResolvedValue({ rows: [] }),
    batch: vi.fn().mockResolvedValue({}),
    stream: vi.fn(),
  };
}

export function spyLogger() {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return logger satisfies Logger;
}

/** Deep, error-aware serialization of everything passed to a logger (messages, causes, stacks). */
export function dumpLoggerCalls(fn: ReturnType<typeof vi.fn>): string {
  return inspect(fn.mock.calls, { depth: 20, showHidden: false });
}
