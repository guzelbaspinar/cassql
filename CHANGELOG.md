# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.1.0] - 2026-12-12

Fixes for the findings of an independent live test run of 2.0.0 (Cassandra 4.1 / 5.0 and
ScyllaDB 2026.4, ESM and CJS).

### Fixed

- **A native `bigint` outside the int64 range was silently wrapped** (`2n ** 64n + 5n` was
  written as `5`, and `WHERE bi = 2n ** 64n + 5n` matched the row with `bi = 5`). Such values now
  throw `CassqlValidationError` before anything is sent, also inside lists, sets, maps and plain
  objects. With the driver's `encoding.useBigIntAsVarint` they are passed through for `varint`
  columns (for small varint values as well, enable `useBigIntAsLong` too, or pass `types.Integer`).
  A circular bound value now throws `CassqlValidationError` instead of overflowing the stack.
- **The driver's `encoding.useBigIntAsLong: true` broke every bigint bind** (cassql converted to
  `Long`, which that mode rejects). cassql now leaves bigints to the driver in that mode.
- A native `bigint` inside a plain object (a `map<text,bigint>` value, `upd.add({ b: 6n })`) is now
  converted like one inside an array, Set or Map.
- `stream(..., { autoPage: false })` read every page (the driver's `client.stream()` ignores
  `autoPage`). It now reads exactly one page; see Added.
- `stream` silently ignored `readTimeout`, `isIdempotent` and `pageState`, and did not validate
  them. It now validates and forwards them like `find`.
- `maxRows` without `autoPage` buffered a whole page (up to 5000 rows by default) before
  rejecting. The page size is now capped at `maxRows + 1`.
- Identifiers starting with `_` passed validation and failed on the server with a syntax error.
  They are now rejected client-side (CQL identifiers start with a letter).
- A logger without the methods cassql calls (`error` for `Model` / `batchExecute`, `info` for
  `CassandraClient`) is rejected at construction. Before, a query failure surfaced as
  `TypeError: this.logger.error is not a function` and the real error was lost.
- A condition value of `undefined` (`{ id: undefined }`, an `undefined` operator operand or `$in`
  element) throws `CassqlValidationError` instead of failing on the server with
  `Invalid unset value`. It is never skipped, which would widen the query.
- `upd.add` / `upd.remove` (and plain `$add` / `$remove`) wrap a single scalar into a collection
  of one, like `upd.append` / `upd.prepend`. `upd.add("x")` used to fail in the driver.
- `stream` and `batchExecute` errors now carry the driver message (unless `redactParams` is set),
  like `find`; a batch error's `params` holds the combined bound values instead of `[]`.
- `op.in` / `op.token` now freeze their copied arrays.

### Changed

- **`insertOrThrow` always sends `IF NOT EXISTS`.** Without `ifNotExists: true` it used to send a
  plain `INSERT`, silently overwrite an existing row and never throw. An explicit
  `ifNotExists` other than `true` now throws. Note: this is a lightweight transaction (Paxos),
  so it costs more than a plain insert, and `using.timestamp` (which Cassandra refuses on
  conditional writes) is now rejected client-side.
- **An empty LWT `if: {}`** (update / delete) throws instead of silently becoming an
  unconditional write. `if: null` is no longer ignored.
- **`delete(..., { columns: [] })`** throws instead of deleting the whole row.
- **`concurrency` and `scylla_timeuuid_list_index` are now reserved** (ScyllaDB cannot parse
  them as column names), so the same code behaves the same on Cassandra and ScyllaDB, as with
  `default` / `cast` / `ann` in 2.0.0. Compatibility note: a Cassandra table with a column named
  `concurrency` can no longer be used through cassql's builders (use `raw` or rename the column).
- `orderBy: { column: [] }` throws (`orderBy: []` still means no `ORDER BY`).
- `stream` resolves to `{ pageState? }` instead of `undefined`.
- `batchExecute` resolves to `{ applied, existing? }` instead of `undefined`, and validates and
  forwards `readTimeout` / `isIdempotent` (they were ignored).
- `findPage` / `stream` report the last page's `pageState` as `undefined` (the driver's `null`
  used to leak through, and passing it back threw).

### Added

- `stream(..., { autoPage: false, fetchSize, pageState })` streams a single page and resolves to
  the next `pageState`; `stream` also honours `maxRows` (rejects with `CassqlValidationError`).
- `batchExecute` reports whether a conditional (LWT) batch was applied (`existing` lists every
  returned row).
- `onRead` is typed with the Model's row type. `Primitive` (condition values) accepts
  `types.Tuple` and frozen collections (arrays, Sets, Maps). New exported types `StreamResult`
  and `BatchResult`.
- README: ScyllaDB notes (IN limit of 100 vs the default `maxInListSize` of 2000, future
  timestamp limit, extra keywords, `[applied]` shape) and the server constraints cassql does not
  check.

## [2.0.0] - 2026-12-12

Security hardening release, based on an internal security review whose findings were verified
live against Cassandra 4.1 / 5.0 and ScyllaDB 2026.4 (regression tests in `tests/security/`).

### BREAKING

- **`strict` mode is on by default** (Model and every `build*Query`). Plain operator objects in
  conditions / LWT `if` (`{ $gt: 1 }`, `{ $in: [...] }`, ...), plain update operators
  (`{ $append: x }`, `{ $inc: 1 }`, `{ $mapSet: ... }`, `{ $raw: ... }`, ...) and a plain
  `$token` value now throw `CassqlValidationError`. Plain equality is unaffected.
  **Migration (recommended):** replace them with the trusted helpers —
  `{ price: { $gte: 1 } }` → `{ price: op.gte(1) }`, `{ $gte: a, $lte: b }` →
  `op.range({ gte: a, lte: b })`, `{ $in: ids }` → `op.in(ids)`, `{ $token: {...} }` →
  `op.token(columns, "gt", values)`, `{ $append: x }` → `upd.append(x)`, `{ $inc: n }` →
  `upd.inc(n)`, `{ $mapSet: { key, value } }` → `upd.mapSet(key, value)`, etc.
  **Migration (quick):** pass `strict: false` per call or on the Model to accept plain
  operator objects as in 1.x (never with raw request values).
- **Node.js >= 24 required** (`engines.node`, was `>=18`). Node 18 and 20 are end-of-life
  (and `cassandra-driver` itself already required Node 20+); CI now tests Node 24 and 26, the
  supported LTS lines. No runtime code depends on newer Node features — this narrows what is
  tested and supported.
- Other validation that now throws where 1.x silently accepted input: non-boolean boolean
  options (`"false"`), invalid `fetchSize`, invalid `USING TIMESTAMP`, out-of-range `LIMIT`,
  unknown batch `type`, malformed batch statements, `update` / `delete` without a column
  condition (see Security below).

### Security

- **Operator injection (SEC-01):** `strict` mode (default, see BREAKING) rejects operator
  objects in conditions / LWT `if`, update operators and `$token`, so request JSON can no longer
  turn `col = ?` into `!=`, a range, an `IN` list or a collection mutation.
- **Redaction (SEC-02):** with `redactParams` set, logged driver errors are reduced to
  `{ name, code }` and the driver's message (which can quote a bound value) is no longer
  copied into `CassqlExecutionError.message` (execute, stream and batch paths).
- **Option types (SEC-03):** `allowFiltering`, `distinct`, `ifExists`, `ifNotExists`,
  `autoPage` and `strict` must be real booleans (`"false"` used to enable them);
  `fetchSize` must be a positive integer.
- **USING TIMESTAMP (SEC-04):** only non-negative safe integers or `bigint` up to 2^63-1 are
  accepted. `NaN` / `Infinity` were silently sent as `0` / `Long.MAX_VALUE` by the driver.
- **LIMIT (SEC-05):** `LIMIT` and `PER PARTITION LIMIT` are now bind parameters
  (`LIMIT ?`), restricted to 1..2147483647. Every limit value now shares one prepared statement.
- **stream (SEC-06):** rows are processed strictly one at a time (`onRead` is awaited);
  a throwing `onRead` destroys the stream, stops paging and rejects with that error instead
  of a `CassqlExecutionError` logged once per row.
- **Batch (SEC-07, SEC-09):** unknown `type` values (e.g. `"LOGGED"`) throw instead of silently
  sending an UNLOGGED batch; `batchExecute` now applies `using.timestamp` and rejects
  `using.ttl` (CQL BATCH supports `USING TIMESTAMP` only — set TTL per statement); batch statements
  must each be a single `INSERT` / `UPDATE` / `DELETE` with a string query and array params.
- **Prototype pollution gadget (SEC-10):** options and `$token` / `$or` are read from own
  properties only.
- **Reserved words (SEC-11):** the list now matches CQL (adds `with`, `null`, `nan`, `infinity`,
  `view`, `to`, `on`, ...).
- **Mutations without WHERE (SEC-12):** `update` / `delete` require at least one column
  condition (a `$token`-only filter is refused).
- **Exec options:** `consistency` (must be a `types.consistencies` value), `readTimeout`
  (positive integer; `0` would disable the timeout), `isIdempotent` (boolean) and `pageState`
  (hex string or Buffer) are validated instead of being forwarded as-is.
- **Error robustness (SEC-13):** malformed input (bigint / circular identifiers, bad `$mapSet`
  operands, bad delete selectors) raises `CassqlValidationError` instead of `TypeError`;
  rejected input is shown as a bounded, escaped preview in error messages.

### Added

- **Trusted operator helpers** `op` (`eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `in`, `contains`,
  `containsKey`, `range`, `token`) and `upd` (`append`, `prepend`, `add`, `remove`, `inc`,
  `mapSet`, `listSetIndex`, `raw`), plus `isTrustedOperator`. Their objects carry a hidden
  symbol-keyed marker that JSON cannot produce, so strict mode accepts them while rejecting
  request look-alikes — user-controlled fields in the same call stay protected.
- `ModelOptions.strict` (default `true`), `ModelOptions.maxInListSize` and per-call `strict` / `maxInListSize`.
- `ExecOptions.maxRows` to cap rows buffered by `autoPage`.
- `redactAllParams` helper and `DEFAULT_MAX_IN_LIST_SIZE` export; `ConditionOptions` and `TokenCondition` types.
- **ScyllaDB support** (tested): the live suite runs against Cassandra 4.1, Cassandra 5.0 and
  ScyllaDB 2026.4 on every pull request (new CI job `live`).
- `instanceof` on cassql errors also works across the CommonJS and ESM copies of the package
  (and across duplicate installs).

### Changed

- Generated CQL uses `LIMIT ?` / `PER PARTITION LIMIT ?` (update tests that assert on query text).
- `stream` no longer runs async `onRead` callbacks concurrently.
- Non-reserved keywords `key`, `ttl`, `timestamp`, `values`, `exists`, `filtering`, `counter`
  are now accepted as column names; `default`, `cast` and `ann` (reserved by ScyllaDB) are
  now rejected on every server.
- Types: `Model<T>` / `FindResult<T>` accept `interface` row types (constraint is now
  `object`); `{ $token: op.token(...) }` type-checks against `Conditions`.
- Dev tooling: vitest 5.1, @vitest/coverage-v8 5.1, tsup 9.0, rimraf 6.1, @types/node 24
  (`npm audit` clean, dev dependencies included). Publish workflow runs on Node 24.24.0. `npm run lint` now also type-checks the tests.
- Publish workflow is **staged-only**: `npm stage publish` with approval on npmjs.com. The
  silent fallback to `npm publish` was removed — up to 1.0.0 staging failed with 403 and every
  release went live without approval (see RELEASING.md for the required npm setting).
- CI: GitHub Actions pinned to commit SHAs; manual publish restricted to `main` / `v*` tags;
  coverage thresholds are now actually enforced (the config was ignored before) and include
  the security suite.

## [1.0.0] - 2026-10-05

### Changed

- First **stable** release. The **0.x** series covered the development / pre-release period; **1.0.0** has the same behavior as **0.1.12** (no breaking API changes).

## [0.1.12] - 2026-10-04

### Fixed

- `ExecOptions.autoPage` on `find` / `raw` / mutations now pages by following `pageState` until exhausted (`client.execute` does not auto-page; only `stream` / `eachRow` do in the driver).

## [0.1.11] - 2026-10-04

### Fixed

- `Model.execute` forwarded `ExecOptions.autoPage` to the driver (insufficient alone for `execute`; use 0.1.12).
- `Model.stream` waits for all `onRead` callbacks (including async) to finish before calling `onEnd` and resolving.
- Native JavaScript `bigint` bind values are coerced to `types.Long` before `execute`, `stream`, and `batchExecute`.

## [0.1.10] - 2026-10-02

### Fixed

- `Model.batchExecute` with `type: "counter"` now sends `logged: false` to the driver (counter batches cannot be LOGGED).
- Driver value types (`types.LocalDate`, `Uuid`, `Long`, ...) and other class instances are now bound as plain values in `WHERE` conditions instead of throwing `CassqlUnsupportedError`.
- List `$append` / `$prepend` accept a single scalar element (wrapped into an array automatically).

### Docs

- `$token` compares by partitioner hash, not by raw key order: `TOKEN(id) > TOKEN(2)` does not mean `id > 2`. Page using the token of the last-seen row.

## [0.1.9] - 2026-09-23

### Changed

- No user-facing library changes. Patch versions 0.1.6–0.1.9 were published to npm during Trusted Publishing (OIDC) troubleshooting; package contents match 0.1.5 aside from the version field.

## [0.1.5] - 2026-09-19

### Changed

- **Publish CI:** Removed temporary OIDC debug logging from the publish workflow; continues **npm stage publish** (fetch-kit model).

### Fixed

- **Dependencies:** `overrides` pin `adm-zip` to 0.6.1 (transitive via `cassandra-driver` audit advisory).

## [0.1.4] - 2026-09-14

### Fixed

- **UPDATE:** Unknown `$`-prefixed mutation operators (e.g. typo `$apend`) now throw `CassqlUnsupportedError` instead of being written as a literal column value. Use `{ $raw: value }` when you intentionally set a literal object that looks like an operator.
- **WHERE:** Operator lookup uses a prototype-less map so keys such as `toString` or `constructor` are rejected like other unsupported operators.
- **WHERE:** `$in` and oversized `$token.value` lists are capped at 2000 elements with `CassqlValidationError`; bound values are appended in a loop to avoid stack overflow from spread on huge arrays.
- **ORDER BY:** Entries missing `column` or `order` throw `CassqlValidationError` instead of being silently dropped.
- **stream():** Query-building validation errors reject the returned Promise (method is `async`), consistent with other `Model` methods.
- **$inc:** Rejects non-finite numbers (`NaN`, `±Infinity`).

### Added

- **`Model` options:** Optional `redactParams` hook masks bound values in `logger.error` output only; `CassqlExecutionError.params` remains raw for debugging.
- **`redactParamsForLogging`:** Exported helper to apply the same masking outside `Model` if needed.
- **README:** Warning about sensitive data in execution error params and how to use `redactParams`.

### Changed

- **`Model.batchExecute`:** Optional fifth argument `redactParams` for batch failure logs.

## [0.1.3] - 2026-09-12

### Changed

- Publish workflow restored to **npm stage publish** (fetch-kit model): CI stages releases; approve on npmjs.com or with `npm stage approve` (2FA).

## [0.1.1] - 2026-03-12

### Changed

- Publish workflow: detect existing npm versions using `package.json` `name` (scoped package).
- README: npm version and license badges.

## [0.1.0] - 2026-03-12

### Added

- Initial public release of **@guzelbaspinar/cassql**: secure, ORM-style Cassandra (CQL) query builder.
- `Model` API: `find`, `findOne`, `findPage`, `count`, `stream`, `insert`, `insertOrThrow`, `update`, `delete`, `raw`, and batch helpers.
- Parameterized CQL with strict identifier validation, dual **CJS** / **ESM** / TypeScript builds.
- GitHub Actions CI (Node 20/22, coverage thresholds) and npm OIDC stage publish workflow.
