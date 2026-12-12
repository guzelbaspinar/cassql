import { types } from "cassandra-driver";
import { CassqlValidationError } from "./errors";

const INT32_MAX = 2147483647;
const LONG_MAX = 9223372036854775807n;

/**
 * Safe, bounded, single-line preview of an arbitrary caller value for error messages.
 * Never throws (bigint, circular structures, exotic objects) and never reflects control
 * characters or unbounded attacker input back into `Error.message`.
 */
export function describeInput(v: unknown, max = 64): string {
  let s: string;
  try {
    if (typeof v === "bigint") s = `${v}n`;
    else if (typeof v === "function") s = "[function]";
    else if (typeof v === "symbol" || v === undefined) s = String(v);
    else s = JSON.stringify(v);
  } catch {
    s = Array.isArray(v) ? "[array]" : `[${typeof v}]`;
  }
  if (typeof s !== "string") s = `[${typeof v}]`; // e.g. an object whose toJSON() returns undefined
  // eslint-disable-next-line no-control-regex
  s = s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return s.length > max ? `${s.slice(0, max)}…(${s.length} chars)` : s;
}

/** `undefined` -> false; a real boolean -> itself; anything else (e.g. the string "false") throws. */
export function optBool(name: string, v: unknown): boolean {
  if (v === undefined) return false;
  if (typeof v !== "boolean") {
    throw new CassqlValidationError(`${name} must be a boolean, got ${describeInput(v)}`);
  }
  return v;
}

/** Like `optBool`, but `undefined` yields `fallback` (used for options that default to true). */
export function optBoolDefault(name: string, v: unknown, fallback: boolean): boolean {
  return v === undefined ? fallback : optBool(name, v);
}

/** Validates an optional positive safe integer in 1..max (default: CQL int32 max). */
export function optPositiveInt(name: string, v: unknown, max = INT32_MAX): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1 || v > max) {
    throw new CassqlValidationError(`${name} must be an integer between 1 and ${max}, got ${describeInput(v)}`);
  }
  return v;
}

const CONSISTENCIES = new Set<number>(Object.values(types.consistencies) as number[]);

/** A driver consistency level (`types.consistencies.*`), never an arbitrary number or a name string. */
export function optConsistency(v: unknown): types.consistencies | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !CONSISTENCIES.has(v)) {
    throw new CassqlValidationError(`consistency must be one of types.consistencies, got ${describeInput(v)}`);
  }
  return v as types.consistencies;
}

/** Driver paging state: the hex string returned as `pageState`, or a Buffer. */
export function optPageState(v: unknown): string | Buffer | undefined {
  if (v === undefined) return undefined;
  if (Buffer.isBuffer(v)) return v;
  if (typeof v !== "string" || !/^(?:[0-9a-f]{2})+$/i.test(v)) {
    throw new CassqlValidationError(`pageState must be the hex string returned by findPage (or a Buffer), got ${describeInput(v)}`);
  }
  return v;
}

/** Optional boolean that keeps `undefined` (so the driver default applies). */
export function optBoolOrUndefined(name: string, v: unknown): boolean | undefined {
  return v === undefined ? undefined : optBool(name, v);
}

/**
 * `USING TIMESTAMP` value: microseconds since epoch, as a non-negative safe integer or a
 * bigint up to 2^63-1. Rejects NaN / ±Infinity (which the driver silently turns into 0 /
 * Long.MAX_VALUE), negatives, fractions and unsafe (precision-losing) numbers.
 */
export function assertTimestamp(name: string, v: unknown): number | bigint {
  const ok =
    (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) ||
    (typeof v === "bigint" && v >= 0n && v <= LONG_MAX);
  if (!ok) {
    throw new CassqlValidationError(
      `${name} must be a non-negative safe integer or bigint (microseconds since epoch), got ${describeInput(v)}`
    );
  }
  return v as number | bigint;
}

/**
 * Copies options into a null-prototype object. Own enumerable properties are copied, plus
 * properties inherited from *custom* prototypes (class instances, `Object.create(defaults)`,
 * class methods such as a `redactParams()` method) — but never anything inherited from
 * `Object.prototype`, so a polluted `Object.prototype` can never turn an option on.
 */
export function ownProps<T extends object>(obj: T | undefined | null): Partial<T> {
  const out = Object.create(null) as Partial<T>;
  if (obj === undefined || obj === null) return out;
  if (typeof obj !== "object") {
    throw new CassqlValidationError(`options must be an object, got ${describeInput(obj)}`);
  }
  const target = out as Record<string, unknown>;
  const source = obj as Record<string, unknown>;
  for (const k of Object.keys(obj)) target[k] = source[k];
  for (let p = Object.getPrototypeOf(obj); p !== null && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
    for (const k of Object.getOwnPropertyNames(p)) {
      if (k !== "constructor" && !(k in target)) target[k] = source[k];
    }
  }
  return out;
}

/** True for `{}` literals / null-prototype objects (not arrays, Dates, Buffers, class instances). */
export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * A logger must provide the method the caller will invoke on failure; otherwise a query error
 * would surface as `TypeError: logger.error is not a function` and the real error would be lost.
 */
export function assertLogger(logger: unknown, method: "error" | "info", context: string): void {
  if (
    logger === null ||
    (typeof logger !== "object" && typeof logger !== "function") ||
    typeof (logger as Record<string, unknown>)[method] !== "function"
  ) {
    throw new CassqlValidationError(`${context} must be an object with an ${method}() method, got ${describeInput(logger)}`);
  }
}
