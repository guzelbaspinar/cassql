import type cassandra from "cassandra-driver";
import { assertValidTableRef } from "./util/identifiers";
import {
  CassqlError,
  CassqlExecutionError,
  CassqlNotAppliedError,
  CassqlValidationError,
  redactParamsForLogging,
} from "./util/errors";
import { ConditionOptions, Conditions } from "./util/conditions";
import { buildSelectQuery, buildCountQuery, SelectOptions, BuiltQuery } from "./query/select";
import { buildInsertQuery, InsertOptions } from "./query/insert";
import { buildUpdateQuery, UpdateFields, UpdateOptions } from "./query/update";
import { buildDeleteQuery, DeleteOptions } from "./query/delete";
import { assertBatchStatements, assertBatchType, assertBatchUsing, buildBatchQuery, BatchOptions } from "./query/batch";
import { noopLogger, type Logger } from "./client";
import { bigIntEncodingOf, coerceBindParams, coerceBindValue, type BigIntEncoding } from "./util/bind";
import {
  assertLogger,
  assertTimestamp,
  describeInput,
  optBool,
  optBoolDefault,
  optBoolOrUndefined,
  optConsistency,
  optPageState,
  optPositiveInt,
  ownProps,
} from "./util/validate";

export type Row = Record<string, unknown>;
export type OnReadCallback<R = Row> = (row: R) => void | Promise<void>;
export type OnEndCallback = () => void | Promise<void>;

/** Options forwarded to the driver's `client.execute` (consistency, hints, etc). */
export interface ExecOptions {
  /** One of `types.consistencies` (validated). */
  consistency?: cassandra.types.consistencies;
  isIdempotent?: boolean;
  /** Positive integer page size. */
  fetchSize?: number;
  /** The `pageState` returned by `findPage` (hex string) or a Buffer. */
  pageState?: string | Buffer;
  /** Per-query read timeout in milliseconds, a positive integer (maps to the driver's `readTimeout`; 0 would disable it). */
  readTimeout?: number;
  /**
   * Follow `pageState` until exhausted and return every row (must be a real boolean). Default
   * `false` for `find` / `raw`, `true` for `stream` (`autoPage: false` streams one page only).
   */
  autoPage?: boolean;
  /**
   * Upper bound on rows a call may read (with or without `autoPage`, and in `stream`). When
   * exceeded the call rejects with `CassqlValidationError` instead of returning an unbounded
   * result set. While it is set, the page size is capped at `maxRows + 1`, so a single page can
   * never buffer more than that. Without it (or a `limit`), `autoPage` loads the whole result
   * into memory.
   */
  maxRows?: number;
}

/** What `stream` resolves to: the next page's `pageState` when `autoPage: false` left rows unread. */
export interface StreamResult {
  pageState?: string;
}

/**
 * What `batchExecute` resolves to. `applied` is false only when a conditional (LWT) batch was
 * not applied; `existing` then holds every row the server returned (one per conditional
 * statement, with the current values).
 */
export interface BatchResult {
  applied: boolean;
  existing?: Row[];
}

export interface FindResult<T extends object = Row> {
  rows: T[];
  pageState?: string;
}

/**
 * A statement built ahead of time (e.g. via `Model.buildInsert`) for use inside
 * `batchExecute`.
 */
export interface Statement extends BuiltQuery {}

/** Options controlling the `Model` instance itself (not a single query). */
export interface ModelOptions {
  /**
   * Optional redaction hook applied to `params` right before they are passed to
   * `logger.error(...)`. When set, the logged driver error is also reduced to
   * `{ name, code }` and the driver's message (which can quote a bound value) is left out
   * of `CassqlExecutionError.message`. The error's own `.params` and `.cause` stay raw.
   */
  redactParams?: (params: unknown[]) => unknown[];
  /**
   * Default for every query of this Model (default **true**): plain operator objects, update
   * operators and `$token` are rejected unless built with the trusted `op.*` / `upd.*` helpers
   * (see `ConditionOptions.strict`). Set `false` only for a Model whose conditions / update
   * values never come from request data.
   */
  strict?: boolean;
  /** Default `$in` / `$token.value` size limit for this Model (default 2000). */
  maxInListSize?: number;
}

type Redactor = ((params: unknown[]) => unknown[]) | undefined;

/** With a redactor configured, never hand the raw driver error (whose message may quote values) to the logger. */
function errorForLog(error: unknown, redact: Redactor): unknown {
  if (!redact) return error;
  const e = Object(error) as { name?: unknown; code?: unknown };
  return { name: e.name, code: e.code };
}

function failureMessage(prefix: string, error: unknown, redact: Redactor): string {
  return redact ? prefix : `${prefix}: ${(error as Error)?.message}`;
}

/** Default page size of the driver when neither the call nor the client sets one. */
const DRIVER_DEFAULT_FETCH_SIZE = 5000;

/** Reads `[applied]` from a conditional (LWT) result; a result without it was applied. */
function lwtOutcome(rows: unknown[] | undefined): { applied: boolean; existing?: Row } {
  const row = rows?.[0] as (Row & { "[applied]"?: unknown }) | undefined;
  const applied = row && "[applied]" in row ? Boolean(row["[applied]"]) : true;
  return { applied, existing: applied ? undefined : row };
}

/** Marks an exception that must reach the caller unwrapped (its `onRead` error, or a maxRows rejection). */
class CallbackFailure {
  constructor(readonly inner: unknown) {}
}

/**
 * `T` describes a row. Both `type` aliases and `interface`s work (the constraint is `object`,
 * so interfaces without an index signature are accepted).
 */
export class Model<T extends object = Row> {
  protected readonly table: string;
  protected readonly client: cassandra.Client;
  protected readonly logger: Logger;
  protected readonly redactParams?: (params: unknown[]) => unknown[];
  protected readonly strict: boolean;
  protected readonly maxInListSize?: number;

  constructor(tableName: string, client: cassandra.Client, logger: Logger = noopLogger, options: ModelOptions = {}) {
    this.table = assertValidTableRef(tableName, "Model table name");
    assertLogger(logger, "error", "Model logger");
    this.client = client;
    this.logger = logger;
    const o = ownProps(options);
    if (o.redactParams !== undefined && typeof o.redactParams !== "function") {
      throw new CassqlValidationError("redactParams must be a function (params: unknown[]) => unknown[]");
    }
    this.redactParams = o.redactParams;
    this.strict = optBoolDefault("strict", o.strict, true);
    this.maxInListSize = optPositiveInt("maxInListSize", o.maxInListSize);
  }

  /** Per-call options merged with this Model's strict / maxInListSize defaults (own props only). */
  private builderOpts<O extends ConditionOptions>(options: O | undefined): O {
    const o = ownProps(options) as O;
    if (o.strict === undefined) o.strict = this.strict;
    if (o.maxInListSize === undefined && this.maxInListSize !== undefined) o.maxInListSize = this.maxInListSize;
    return o;
  }

  /** The driver's bigint encoding flags (`encoding.useBigIntAsLong` / `useBigIntAsVarint`). */
  private encodingFlags(): BigIntEncoding {
    return bigIntEncodingOf(this.client);
  }

  /** The client's configured page size, or the driver default. */
  private defaultFetchSize(): number {
    const fs = (this.client as { options?: { queryOptions?: { fetchSize?: unknown } } } | undefined)?.options?.queryOptions
      ?.fetchSize;
    return typeof fs === "number" && Number.isSafeInteger(fs) && fs > 0 ? fs : DRIVER_DEFAULT_FETCH_SIZE;
  }

  /**
   * Validates the exec options shared by `execute` and `stream` (own props only). With
   * `maxRows`, the page size is capped at `maxRows + 1` so a page can never buffer more.
   */
  private execOptions(options: ExecOptions | undefined, autoPageDefault: boolean) {
    const o = ownProps(options);
    const autoPage = o.autoPage === undefined ? autoPageDefault : optBool("autoPage", o.autoPage);
    const maxRows = optPositiveInt("maxRows", o.maxRows, Number.MAX_SAFE_INTEGER);
    let fetchSize = optPositiveInt("fetchSize", o.fetchSize);
    if (maxRows !== undefined) fetchSize = Math.min(fetchSize ?? this.defaultFetchSize(), maxRows + 1);
    return {
      autoPage,
      maxRows,
      pageState: optPageState(o.pageState),
      driver: {
        prepare: true as const,
        consistency: optConsistency(o.consistency),
        isIdempotent: optBoolOrUndefined("isIdempotent", o.isIdempotent),
        fetchSize,
        readTimeout: optPositiveInt("readTimeout", o.readTimeout),
      },
    };
  }

  // ---------------------------------------------------------------------
  // SELECT
  // ---------------------------------------------------------------------

  async find(conditions: Conditions = {}, attributes: string[] = [], options: SelectOptions & ExecOptions = {}): Promise<T[]> {
    const { query, params } = buildSelectQuery(this.table, conditions, attributes, this.builderOpts(options));
    const result = await this.execute(query, params, options);
    return (result.rows as T[]) ?? [];
  }

  /** Like `find`, but also returns the driver's paging state for manual pagination. */
  async findPage(
    conditions: Conditions = {},
    attributes: string[] = [],
    options: SelectOptions & ExecOptions = {}
  ): Promise<FindResult<T>> {
    const { query, params } = buildSelectQuery(this.table, conditions, attributes, this.builderOpts(options));
    const result = await this.execute(query, params, options);
    return { rows: (result.rows as T[]) ?? [], pageState: result.pageState };
  }

  async findOne(conditions: Conditions = {}, attributes: string[] = [], options: SelectOptions & ExecOptions = {}): Promise<T | null> {
    const rows = await this.find(conditions, attributes, { ...ownProps(options), limit: 1 });
    return rows[0] ?? null;
  }

  async count(
    conditions: Conditions = {},
    options: Pick<SelectOptions, "allowFiltering" | "strict" | "maxInListSize"> & ExecOptions = {}
  ): Promise<number> {
    const { query, params } = buildCountQuery(this.table, conditions, this.builderOpts(options));
    const result = await this.execute(query, params, options);
    const row = result.rows?.[0] as { count?: cassandra.types.Long | number } | undefined;
    if (!row || row.count === undefined) return 0;
    return typeof row.count === "number" ? row.count : Number(row.count);
  }

  /**
   * Streams rows one at a time: `onRead` is awaited before the next row is read, so an
   * async callback never runs concurrently and the result set is never buffered. If
   * `onRead` throws, the driver stream is destroyed (no further pages are fetched) and the
   * promise rejects with that same error. Driver failures reject with `CassqlExecutionError`.
   *
   * Pages are followed automatically by default. With `autoPage: false` only one page
   * (`fetchSize` rows, starting at `pageState`) is read and the promise resolves to the next
   * `{ pageState }`. With `maxRows`, more rows than that reject with `CassqlValidationError`.
   */
  async stream(
    conditions: Conditions,
    attributes: string[],
    onRead: OnReadCallback<T>,
    onEnd: OnEndCallback = () => {},
    options: SelectOptions & ExecOptions = {}
  ): Promise<StreamResult> {
    if (typeof onRead !== "function") {
      throw new CassqlValidationError("onRead must be a function");
    }
    const { query, params } = buildSelectQuery(this.table, conditions, attributes, this.builderOpts(options));
    const x = this.execOptions(options, true);
    const boundParams = coerceBindParams(params, this.encodingFlags());
    const tooMany = () =>
      new CassqlValidationError(`stream exceeded maxRows (${x.maxRows}); narrow the query or raise maxRows`);
    const failure = (error: unknown) => {
      this.logger.error("cassql stream error", {
        query,
        params: redactParamsForLogging(params, this.redactParams),
        error: errorForLog(error, this.redactParams),
      });
      return new CassqlExecutionError(failureMessage("Cassandra stream error", error, this.redactParams), query, params, error);
    };

    if (!x.autoPage) {
      // The driver's client.stream() always follows every page, so a single page is read here.
      let result: { rows?: unknown[]; pageState?: string } | undefined;
      try {
        result = await this.client.execute(query, boundParams, { ...x.driver, pageState: x.pageState });
      } catch (error) {
        throw failure(error);
      }
      const rows = (result?.rows ?? []) as T[];
      if (x.maxRows !== undefined && rows.length > x.maxRows) throw tooMany();
      for (const row of rows) await onRead(row);
      await onEnd();
      return { pageState: result?.pageState ?? undefined };
    }

    const stream = this.client.stream(query, boundParams, {
      ...x.driver,
      autoPage: true,
      pageState: x.pageState,
    }) as unknown as NodeJS.ReadableStream & AsyncIterable<T> & { destroy?: () => void };

    let count = 0;
    try {
      for await (const row of stream) {
        if (x.maxRows !== undefined && ++count > x.maxRows) {
          stream.destroy?.();
          throw new CallbackFailure(tooMany());
        }
        try {
          await onRead(row);
        } catch (cbErr) {
          stream.destroy?.();
          throw new CallbackFailure(cbErr);
        }
      }
    } catch (error) {
      if (error instanceof CallbackFailure) throw error.inner;
      throw failure(error);
    }
    await onEnd();
    return {};
  }

  // ---------------------------------------------------------------------
  // INSERT
  // ---------------------------------------------------------------------

  /**
   * Inserts a row. When `options.ifNotExists` is set, returns whether the write was
   * applied (Lightweight Transaction); throws `CassqlNotAppliedError` if you'd rather
   * treat "already exists" as an error — use `insertOrThrow` for that behavior.
   */
  async insert(data: Record<string, unknown>, options: InsertOptions & ExecOptions = {}): Promise<{ applied: boolean; existing?: Row }> {
    const { query, params } = buildInsertQuery(this.table, data, options);
    const result = await this.execute(query, params, options);
    if (!options.ifNotExists) return { applied: true };
    return lwtOutcome(result.rows);
  }

  /**
   * Inserts a row only if it does not exist yet (`INSERT ... IF NOT EXISTS`, always) and
   * throws `CassqlNotAppliedError` when it already exists. Use `insert` for a plain upsert.
   */
  async insertOrThrow(data: Record<string, unknown>, options: InsertOptions & ExecOptions = {}): Promise<void> {
    const o = ownProps(options);
    if (o.ifNotExists !== undefined && o.ifNotExists !== true) {
      throw new CassqlValidationError(
        `insertOrThrow always uses IF NOT EXISTS (got ifNotExists: ${describeInput(o.ifNotExists)}); use insert() for a plain upsert`
      );
    }
    if (o.using !== undefined && o.using !== null && ownProps(o.using).timestamp !== undefined) {
      throw new CassqlValidationError(
        "insertOrThrow uses IF NOT EXISTS, which cannot be combined with using.timestamp (Cassandra rejects custom timestamps on conditional writes)"
      );
    }
    const { applied, existing } = await this.insert(data, { ...o, ifNotExists: true });
    if (!applied) {
      throw new CassqlNotAppliedError(`INSERT IF NOT EXISTS was not applied on "${this.table}": row already exists`, existing);
    }
  }

  // ---------------------------------------------------------------------
  // UPDATE
  // ---------------------------------------------------------------------

  async update(
    updateFields: UpdateFields,
    conditions: Conditions,
    options: UpdateOptions & ExecOptions = {}
  ): Promise<{ applied: boolean; existing?: Row }> {
    const { query, params } = buildUpdateQuery(this.table, updateFields, conditions, this.builderOpts(options));
    const result = await this.execute(query, params, options);
    if (!options.ifExists && !options.if) return { applied: true };
    return lwtOutcome(result.rows);
  }

  // ---------------------------------------------------------------------
  // DELETE
  // ---------------------------------------------------------------------

  async delete(conditions: Conditions, options: DeleteOptions & ExecOptions = {}): Promise<{ applied: boolean; existing?: Row }> {
    const { query, params } = buildDeleteQuery(this.table, conditions, this.builderOpts(options));
    const result = await this.execute(query, params, options);
    if (!options.ifExists && !options.if) return { applied: true };
    return lwtOutcome(result.rows);
  }

  // ---------------------------------------------------------------------
  // Statement builders (for composing a BATCH across one or more Models)
  // ---------------------------------------------------------------------

  buildInsert(data: Record<string, unknown>, options: InsertOptions = {}): Statement {
    return buildInsertQuery(this.table, data, options);
  }

  buildUpdate(updateFields: UpdateFields, conditions: Conditions, options: UpdateOptions = {}): Statement {
    return buildUpdateQuery(this.table, updateFields, conditions, this.builderOpts(options));
  }

  buildDelete(conditions: Conditions, options: DeleteOptions = {}): Statement {
    return buildDeleteQuery(this.table, conditions, this.builderOpts(options));
  }

  // ---------------------------------------------------------------------
  // BATCH (static: combines statements possibly spanning several Models/tables)
  // ---------------------------------------------------------------------

  /**
   * Executes the statements as one BATCH. Resolves to `{ applied }`: `false` (with the
   * current values in `existing`) only when a conditional (LWT) batch was not applied.
   * Of the exec options, `consistency`, `readTimeout` and `isIdempotent` apply to a batch
   * (validated); paging options do not.
   */
  static async batchExecute(
    client: cassandra.Client,
    statements: Statement[],
    options: BatchOptions & ExecOptions = {},
    logger: Logger = noopLogger,
    redactParams?: (params: unknown[]) => unknown[]
  ): Promise<BatchResult> {
    assertLogger(logger, "error", "batchExecute logger");
    if (redactParams !== undefined && typeof redactParams !== "function") {
      throw new CassqlValidationError("redactParams must be a function (params: unknown[]) => unknown[]");
    }
    const queries = assertBatchStatements(statements);
    const o = ownProps(options);
    const type = assertBatchType(o.type);
    const consistency = optConsistency(o.consistency);
    const readTimeout = optPositiveInt("readTimeout", o.readTimeout);
    const isIdempotent = optBoolOrUndefined("isIdempotent", o.isIdempotent);
    assertBatchUsing(o.using);
    const using = ownProps(o.using);
    const timestamp =
      using.timestamp === undefined ? undefined : coerceBindValue(assertTimestamp("using.timestamp", using.timestamp));
    // Built up-front (validated above) so the catch block cannot itself throw.
    const combined = buildBatchQuery(statements, options);
    const enc = bigIntEncodingOf(client);
    const prepared = statements.map((s, i) => ({ query: queries[i] as string, params: coerceBindParams(s.params, enc) }));
    let result: { rows?: unknown[] } | undefined;
    try {
      // COUNTER batches cannot be LOGGED, so the driver must be told `logged: false`
      // for both "unlogged" and "counter". `logged: false` disables cross-partition
      // atomicity for better throughput; LOGGED (the default) is atomic but slower.
      result = await client.batch(prepared, {
        prepare: true,
        logged: type === undefined || type === "logged",
        consistency,
        readTimeout,
        isIdempotent,
        ...(timestamp === undefined ? {} : { timestamp: timestamp as cassandra.types.Long }),
      });
    } catch (error) {
      const loggedStatements = statements.map((s, i) => ({ query: queries[i], params: redactParamsForLogging(s.params, redactParams) }));
      logger.error("cassql batch error", { statements: loggedStatements, error: errorForLog(error, redactParams) });
      throw new CassqlExecutionError(
        failureMessage("Cassandra batch error", error, redactParams),
        combined.query,
        combined.params,
        error
      );
    }
    const { applied } = lwtOutcome(result?.rows);
    return applied ? { applied } : { applied, existing: result?.rows as Row[] };
  }

  /** Escape hatch: build (but do not execute) a raw combined `BEGIN BATCH ... APPLY BATCH` string. */
  static buildBatch(statements: Statement[], options: BatchOptions = {}): Statement {
    return buildBatchQuery(statements, options);
  }

  // ---------------------------------------------------------------------
  // Raw escape hatch
  // ---------------------------------------------------------------------

  /**
   * Executes an arbitrary CQL string with bound parameters. This is the deliberate
   * escape hatch for anything cassql's builders don't cover (custom functions, DDL,
   * etc). Callers are responsible for never concatenating untrusted input into `query`;
   * all dynamic values must go through `params`.
   */
  async raw(query: string, params: unknown[] = [], options: ExecOptions = {}): Promise<Row[]> {
    const result = await this.execute(query, params, options);
    return (result.rows as Row[]) ?? [];
  }

  private async execute(
    query: string,
    params: unknown[],
    options: ExecOptions = {}
  ): Promise<{ rows: Row[] | undefined; pageState?: string }> {
    const x = this.execOptions(options, false);
    const { maxRows } = x;
    const boundParams = coerceBindParams(params, this.encodingFlags());
    try {
      if (!x.autoPage) {
        const result = await this.client.execute(query, boundParams, {
          ...x.driver,
          pageState: x.pageState,
        });
        if (maxRows !== undefined && (result?.rows?.length ?? 0) > maxRows) {
          throw new CassqlValidationError(`query returned more than maxRows (${maxRows}) rows; narrow it or raise maxRows`);
        }
        return { rows: result?.rows as Row[] | undefined, pageState: result?.pageState ?? undefined };
      }

      const rows: Row[] = [];
      let pageState: string | Buffer | undefined = x.pageState;
      for (;;) {
        const result = await this.client.execute(query, boundParams, {
          ...x.driver,
          pageState,
        });
        if (result?.rows?.length) rows.push(...(result.rows as Row[]));
        if (maxRows !== undefined && rows.length > maxRows) {
          throw new CassqlValidationError(`autoPage exceeded maxRows (${maxRows}); narrow the query or raise maxRows`);
        }
        if (!result?.pageState) {
          return { rows };
        }
        pageState = result.pageState;
      }
    } catch (error) {
      if (error instanceof CassqlError) throw error;
      this.logger.error("cassql execute error", {
        query,
        params: redactParamsForLogging(params, this.redactParams),
        error: errorForLog(error, this.redactParams),
      });
      throw new CassqlExecutionError(failureMessage("Cassandra query failed", error, this.redactParams), query, params, error);
    }
  }
}
