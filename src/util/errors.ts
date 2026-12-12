// Errors carry their class "kinds" under a Symbol.for key, so `err instanceof CassqlValidationError`
// also holds when the error was thrown by the other copy of this package (CommonJS + ESM loaded
// in the same process, or two installed versions) — where plain prototype checks would fail.
const KINDS = Symbol.for("@guzelbaspinar/cassql/error-kinds");

export class CassqlError extends Error {
  /** Stable identity used for cross-copy `instanceof` (independent of minified class names). */
  static readonly kind: string = "CassqlError";

  constructor(message: string) {
    super(message);
    this.name = new.target.name;
    Object.setPrototypeOf(this, new.target.prototype);
    const kinds: string[] = [];
    // Walk new.target -> ... -> CassqlError (every class here extends Error).
    for (let c: object = new.target; c !== Error; c = Object.getPrototypeOf(c) as object) {
      if (Object.prototype.hasOwnProperty.call(c, "kind")) kinds.push((c as { kind: string }).kind);
    }
    Object.defineProperty(this, KINDS, { value: Object.freeze(kinds), enumerable: false });
  }

  static [Symbol.hasInstance](instance: unknown): boolean {
    if (Function.prototype[Symbol.hasInstance].call(this, instance)) return true;
    // The cross-copy fallback applies only to cassql's own classes (each declares its own
    // `kind`). A user subclass without its own `kind` would otherwise inherit its parent's and
    // match every plain parent instance — so it keeps plain prototype semantics.
    if (!Object.prototype.hasOwnProperty.call(this, "kind")) return false;
    const kinds = (instance as Record<symbol, unknown> | null | undefined)?.[KINDS];
    return Array.isArray(kinds) && kinds.includes((this as unknown as { kind: string }).kind);
  }
}

/** Thrown when caller input (identifiers, operators, shapes) fails validation. */
export class CassqlValidationError extends CassqlError {
  static readonly kind = "CassqlValidationError";
}

/** Thrown when an unsupported / unknown operator or query shape is used. */
export class CassqlUnsupportedError extends CassqlError {
  static readonly kind = "CassqlUnsupportedError";
}

/**
 * Wraps a driver-level execution failure while preserving the original query/params for
 * debugging.
 *
 * **Security note:** `params` holds the *raw* bound values that were sent to Cassandra —
 * these may include passwords, PII, or other sensitive data supplied by your application.
 * If you log this error (or send it to an error-tracking service such as Sentry), make sure
 * to redact sensitive fields first, e.g. via {@link redactParamsForLogging} or your own
 * masking logic. `Model`'s constructor accepts an optional `redactParams` function that is
 * applied only to what gets logged via its `Logger`; with it set, the driver's own error
 * message (which can quote a bound value) is also kept out of the log and of `message`.
 * The error object's own `.params` and `.cause` are always left unredacted.
 */
export class CassqlExecutionError extends CassqlError {
  static readonly kind = "CassqlExecutionError";
  readonly query: string;
  readonly params: unknown[];
  readonly cause?: unknown;

  constructor(message: string, query: string, params: unknown[], cause?: unknown) {
    super(message);
    this.query = query;
    this.params = params;
    this.cause = cause;
  }
}

/**
 * Applies an optional redaction function to a params array before it is handed to a
 * `Logger`/APM integration. If no `redactor` is provided, `params` is returned unchanged
 * (default behavior is not to redact anything).
 */
export function redactParamsForLogging(params: unknown[], redactor?: (params: unknown[]) => unknown[]): unknown[] {
  if (!redactor) return params;
  return redactor(params);
}

/** Ready-made redactor: replaces every bound value with "[REDACTED]" (use as `redactParams`). */
export function redactAllParams(params: unknown[]): unknown[] {
  return params.map(() => "[REDACTED]");
}

/** Thrown when a Lightweight Transaction (IF ...) is not applied. */
export class CassqlNotAppliedError extends CassqlError {
  static readonly kind = "CassqlNotAppliedError";
  readonly existingRow?: Record<string, unknown>;
  constructor(message: string, existingRow?: Record<string, unknown>) {
    super(message);
    this.existingRow = existingRow;
  }
}
