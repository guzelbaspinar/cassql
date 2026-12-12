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
import { coerceBindParams, coerceBindValue } from "./util/bind";
import {
  assertTimestamp,
  optBool,
  optBoolDefault,
  optBoolOrUndefined,
  optConsistency,
  optPageState,
  optPositiveInt,
  ownProps,
} from "./util/validate";

export type Row = Record<string, unknown>;
export type OnReadCallback = (row: Row) => void | Promise<void>;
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
  /** Follow `pageState` until exhausted and return every row (must be a real boolean). */
  autoPage?: boolean;
  /**
   * Upper bound on rows a call may buffer (with or without `autoPage`). When exceeded the call
   * rejects with `CassqlValidationError` instead of returning an unbounded result set. Without
   * it (or a `limit`), `autoPage` loads the whole result into memory. Not used by `stream`,
   * which never buffers rows.
   */
  maxRows?: number;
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

/** Marks an exception thrown by the caller's own `onRead` callback (not by Cassandra). */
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
   */
  async stream(
    conditions: Conditions,
    attributes: string[],
    onRead: OnReadCallback,
    onEnd: OnEndCallback = () => {},
    options: SelectOptions & ExecOptions = {}
  ): Promise<void> {
    if (typeof onRead !== "function") {
      throw new CassqlValidationError("onRead must be a function");
    }
    const { query, params } = buildSelectQuery(this.table, conditions, attributes, this.builderOpts(options));
    const o = ownProps(options);
    const autoPage = o.autoPage === undefined ? true : optBool("autoPage", o.autoPage);
    const fetchSize = optPositiveInt("fetchSize", o.fetchSize);
    const consistency = optConsistency(o.consistency);

    const stream = this.client.stream(query, coerceBindParams(params), {
      prepare: true,
      autoPage,
      fetchSize,
      consistency,
    }) as unknown as NodeJS.ReadableStream & AsyncIterable<Row> & { destroy?: () => void };

    try {
      for await (const row of stream) {
        try {
          await onRead(row);
        } catch (cbErr) {
          stream.destroy?.();
          throw new CallbackFailure(cbErr);
        }
      }
    } catch (error) {
      if (error instanceof CallbackFailure) throw error.inner;
      this.logger.error("cassql stream error", {
        query,
        params: redactParamsForLogging(params, this.redactParams),
        error: errorForLog(error, this.redactParams),
      });
      throw new CassqlExecutionError("Cassandra stream error", query, params, error);
    }
    await onEnd();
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
    const row = result.rows?.[0] as (Row & { "[applied]"?: boolean }) | undefined;
    const applied = row ? Boolean(row["[applied]"]) : true;
    return { applied, existing: applied ? undefined : row };
  }

  async insertOrThrow(data: Record<string, unknown>, options: InsertOptions & ExecOptions = {}): Promise<void> {
    const { applied, existing } = await this.insert(data, options);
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
    const row = result.rows?.[0] as (Row & { "[applied]"?: boolean }) | undefined;
    const applied = row ? Boolean(row["[applied]"]) : true;
    return { applied, existing: applied ? undefined : row };
  }

  // ---------------------------------------------------------------------
  // DELETE
  // ---------------------------------------------------------------------

  async delete(conditions: Conditions, options: DeleteOptions & ExecOptions = {}): Promise<{ applied: boolean; existing?: Row }> {
    const { query, params } = buildDeleteQuery(this.table, conditions, this.builderOpts(options));
    const result = await this.execute(query, params, options);
    if (!options.ifExists && !options.if) return { applied: true };
    const row = result.rows?.[0] as (Row & { "[applied]"?: boolean }) | undefined;
    const applied = row ? Boolean(row["[applied]"]) : true;
    return { applied, existing: applied ? undefined : row };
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

  static async batchExecute(
    client: cassandra.Client,
    statements: Statement[],
    options: BatchOptions & ExecOptions = {},
    logger: Logger = noopLogger,
    redactParams?: (params: unknown[]) => unknown[]
  ): Promise<void> {
    const queries = assertBatchStatements(statements);
    const o = ownProps(options);
    const type = assertBatchType(o.type);
    const consistency = optConsistency(o.consistency);
    assertBatchUsing(o.using);
    const using = ownProps(o.using);
    const timestamp =
      using.timestamp === undefined ? undefined : coerceBindValue(assertTimestamp("using.timestamp", using.timestamp));
    // Built up-front (validated above) so the catch block cannot itself throw.
    const combinedQuery = buildBatchQuery(statements, options).query;
    const prepared = statements.map((s, i) => ({ query: queries[i] as string, params: coerceBindParams(s.params) }));
    try {
      // COUNTER batches cannot be LOGGED, so the driver must be told `logged: false`
      // for both "unlogged" and "counter". `logged: false` disables cross-partition
      // atomicity for better throughput; LOGGED (the default) is atomic but slower.
      await client.batch(prepared, {
        prepare: true,
        logged: type === undefined || type === "logged",
        consistency,
        ...(timestamp === undefined ? {} : { timestamp: timestamp as cassandra.types.Long }),
      });
    } catch (error) {
      const loggedStatements = statements.map((s, i) => ({ query: queries[i], params: redactParamsForLogging(s.params, redactParams) }));
      logger.error("cassql batch error", { statements: loggedStatements, error: errorForLog(error, redactParams) });
      throw new CassqlExecutionError("Cassandra batch error", combinedQuery, [], error);
    }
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
    const o = ownProps(options);
    const autoPage = optBool("autoPage", o.autoPage);
    const fetchSize = optPositiveInt("fetchSize", o.fetchSize);
    const maxRows = optPositiveInt("maxRows", o.maxRows, Number.MAX_SAFE_INTEGER);
    const initialPageState = optPageState(o.pageState);
    const driverOpts = {
      prepare: true as const,
      consistency: optConsistency(o.consistency),
      isIdempotent: optBoolOrUndefined("isIdempotent", o.isIdempotent),
      fetchSize,
      readTimeout: optPositiveInt("readTimeout", o.readTimeout),
    };
    try {
      const boundParams = coerceBindParams(params);

      if (!autoPage) {
        const result = await this.client.execute(query, boundParams, {
          ...driverOpts,
          pageState: initialPageState,
        });
        if (maxRows !== undefined && (result?.rows?.length ?? 0) > maxRows) {
          throw new CassqlValidationError(`query returned more than maxRows (${maxRows}) rows; narrow it or lower fetchSize`);
        }
        return { rows: result?.rows as Row[] | undefined, pageState: result?.pageState };
      }

      const rows: Row[] = [];
      let pageState: string | Buffer | undefined = initialPageState;
      for (;;) {
        const result = await this.client.execute(query, boundParams, {
          ...driverOpts,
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
