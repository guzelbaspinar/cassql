import { types } from "cassandra-driver";
import { CassqlValidationError } from "./errors";
import { describeInput, isPlainObject } from "./validate";

/** The driver's `encoding` flags that change how a native bigint is bound. */
export interface BigIntEncoding {
  /** Driver `encoding.useBigIntAsLong`: the driver encodes bigint for `bigint` columns itself. */
  bigIntAsLong?: boolean;
  /** Driver `encoding.useBigIntAsVarint`: the driver encodes bigint for `varint` columns itself. */
  bigIntAsVarint?: boolean;
}

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

/** Reads the bigint-related `encoding` flags of a driver client (a mock without `options` means none). */
export function bigIntEncodingOf(client: unknown): BigIntEncoding {
  const encoding = (client as { options?: { encoding?: { useBigIntAsLong?: unknown; useBigIntAsVarint?: unknown } } })
    ?.options?.encoding;
  return {
    bigIntAsLong: encoding?.useBigIntAsLong === true,
    bigIntAsVarint: encoding?.useBigIntAsVarint === true,
  };
}

function coerceBigInt(value: bigint, enc: BigIntEncoding): unknown {
  if (value < INT64_MIN || value > INT64_MAX) {
    // Only a varint column can hold this value. With `useBigIntAsVarint` the driver encodes
    // it (and refuses it for a bigint column); otherwise it would silently wrap modulo 2^64.
    if (enc.bigIntAsVarint) return value;
    throw new CassqlValidationError(
      `bigint ${describeInput(value)} is outside the 64-bit range of a CQL bigint (-2^63 .. 2^63-1); ` +
        "for a varint column pass a types.Integer (or enable both encoding.useBigIntAsLong and encoding.useBigIntAsVarint on the driver)"
    );
  }
  return enc.bigIntAsLong ? value : types.Long.fromString(value.toString());
}

/**
 * Converts values the cassandra-driver cannot bind directly (native bigint) into driver
 * types before execute/stream/batch, recursing into arrays, Sets, Maps and plain objects
 * (map / UDT values). A bigint outside the int64 range is rejected instead of wrapping.
 */
export function coerceBindValue(value: unknown, enc: BigIntEncoding = {}, ancestors: Set<object> = new Set()): unknown {
  if (typeof value === "bigint") {
    return coerceBigInt(value, enc);
  }
  const container = Array.isArray(value) || value instanceof Set || value instanceof Map || isPlainObject(value);
  if (!container) return value;
  if (ancestors.has(value as object)) {
    throw new CassqlValidationError("a bound value contains a circular reference");
  }
  ancestors.add(value as object);
  try {
    const c = (v: unknown) => coerceBindValue(v, enc, ancestors);
    if (Array.isArray(value)) return value.map(c);
    if (value instanceof Set) return new Set([...value].map(c));
    if (value instanceof Map) return new Map([...value.entries()].map(([k, v]) => [c(k), c(v)]));
    // Object.fromEntries defines own data properties, so a "__proto__" key stays a plain key.
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, c(v)]));
  } finally {
    ancestors.delete(value as object);
  }
}

export function coerceBindParams(params: unknown[], enc: BigIntEncoding = {}): unknown[] {
  return params.map((v) => coerceBindValue(v, enc));
}
