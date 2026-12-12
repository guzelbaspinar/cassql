# cassql

[![npm version](https://img.shields.io/npm/v/@guzelbaspinar/cassql.svg)](https://www.npmjs.com/package/@guzelbaspinar/cassql)
[![license](https://img.shields.io/npm/l/@guzelbaspinar/cassql.svg)](https://github.com/guzelbaspinar/cassql/blob/main/LICENSE)

A secure, ORM-style query library for Apache Cassandra and ScyllaDB (CQL). You write queries with familiar
methods (`find`, `insert`, `update`, `delete`, `stream`) and Mongo-style object syntax;
cassql translates them into safe, parameterized CQL.

- **Injection-resistant** — see [Security](#security)
- **CommonJS, ESM, and TypeScript** — works with both `require()` and `import`
- **Broad CQL coverage**: comparison operators, `IN`, `CONTAINS` / `CONTAINS KEY`,
  `ORDER BY`, `LIMIT` / `PER PARTITION LIMIT`, `ALLOW FILTERING`, `DISTINCT`,
  `TOKEN()` pagination, `TTL` / `TIMESTAMP` (`USING`), lightweight transactions
  (`IF EXISTS` / `IF NOT EXISTS` / column-level `IF`), collection (list/set/map)
  updates (`append` / `prepend` / `add` / `remove` / map key set / list index set),
  counter columns, `BATCH` (LOGGED / UNLOGGED / COUNTER), streaming reads with paging,
  and an escape hatch for raw CQL when needed.

## Installation

```bash
npm install @guzelbaspinar/cassql cassandra-driver
```

`cassandra-driver` is a **peer dependency**: you choose the version;
cassql does not pin it to a specific release.

### Compatibility

| | Tested |
|---|---|
| **Apache Cassandra** | 4.1, 5.0 |
| **ScyllaDB** | 2026.4 |
| **cassandra-driver** | ^4.7 (tested with 4.9) |
| **Node.js** | >= 24 (CI: 24, 26 — the supported LTS lines) |

Every pull request runs the live security suite (`tests/security/live`) against a real
Cassandra 4.1, Cassandra 5.0 and ScyllaDB 2026.4 server in CI, in addition to the unit tests.

ScyllaDB notes:

- Recent ScyllaDB versions create keyspaces with tablets, which reject `SimpleStrategy`; use
  `NetworkTopologyStrategy` (e.g. `{'class': 'NetworkTopologyStrategy', 'datacenter1': 1}`).
- ScyllaDB reserves a few extra keywords (`DEFAULT`, `CAST`, `ANN`, `CONCURRENCY`,
  `SCYLLA_TIMEUUID_LIST_INDEX`); cassql rejects them as identifiers on every server so the same
  code behaves identically on Cassandra and ScyllaDB.
- ScyllaDB limits a partition-key `IN` to **100** values by default
  (`max-partition-key-restrictions-per-query`), while cassql's default `maxInListSize` is 2000.
  Set `maxInListSize: 100` (Model or per call) to get a `CassqlValidationError` instead of a
  server error.
- ScyllaDB rejects a `USING TIMESTAMP` more than 3 days in the future (`restrict_future_timestamp`).
- A conditional write that is not applied returns `[applied]: false` plus every selected column
  (as `null` when the row does not exist) on ScyllaDB; cassql's `{ applied, existing }` covers both.

Server constraints (cassql generates the right CQL; the server refuses it by design): `op.ne`
works only in an LWT `if`, not in a `SELECT` `WHERE`; `ORDER BY` only on clustering columns
in their declared (or fully reversed) order; filtering a non-key column needs
`allowFiltering: true`; TTL is at most 20 years; a list index must exist; counters cannot be in
a LOGGED batch; a conditional batch must stay within one partition.

## Quick start

### TypeScript / ESM

```ts
import { CassandraClient, Model, op, upd, redactAllParams } from "@guzelbaspinar/cassql";

const cassClient = new CassandraClient(
  { contactPoints: ["127.0.0.1"], localDataCenter: "datacenter1" },
  console // any object with info / warn / error methods
);

const Stock = new Model("market.stocks", cassClient.client, console, {
  redactParams: redactAllParams, // never log bound values
});
// Models are strict by default: build operators with op.* / upd.* (see Security).

const rows = await Stock.find({ symbol: "GARAN" }, ["symbol", "price"]);
const pricey = await Stock.find({ symbol: "GARAN", price: op.gt(1000) }, ["price"]);
```

### CommonJS

```js
const { CassandraClient, Model } = require("@guzelbaspinar/cassql");

const cassClient = new CassandraClient({
  contactPoints: ["127.0.0.1"],
  localDataCenter: "datacenter1",
});

const Stock = new Model("market.stocks", cassClient.client, console);
```

> **Important:** Do not create a new `CassandraClient` per request. Use a single
> shared instance for the application; the driver manages its connection pool.
> Calling `connect()` is optional — the driver connects on the first query — but you
> may call it at startup to validate connectivity early.

```ts
await cassClient.connect();    // optional: early connection check
await cassClient.disconnect(); // release the pool on shutdown
```

## Examples

Copy-paste examples (table CQL reference and `Model<StockRow>` typing): **[example/usage.md](example/usage.md)**. For connection setup, see [Quick start](#quick-start).

The `example/` directory is not published to npm; it lives in the source repo for documentation only.

## Security

The design priority is staying injection-resistant:

1. **Values are never embedded in query text.** All `WHERE`, `SET`, `VALUES`,
   `USING TTL/TIMESTAMP` and `LIMIT` / `PER PARTITION LIMIT` values use `?` bind markers
   and are sent to the driver with `{ prepare: true }` as prepared statements.
2. **Identifiers (table, column, keyspace names) are strictly validated.** Before
   names appear in query text, they must match `/^[a-zA-Z][a-zA-Z0-9_]*$/` (CQL's
   unquoted identifier: a letter first, so `_x` and `1x` are rejected), stay
   within 128 characters, and not be CQL reserved words (`assertValidIdentifier`).
   This closes an injection vector many ORM-style libraries skip: column names from
   user input (`attributes`, `orderBy.column`, `insert` / `update` field names, etc.)
   never enter the query as raw text. Non-reserved keywords such as `key`, `ttl`,
   `timestamp` or `values` are valid column names.
   - **Quoted / mixed-case identifiers are intentionally unsupported.** Cassandra
     allows quoted identifiers in theory, but escaping them safely adds complexity
     and risk; cassql only permits plain (unquoted) identifiers.
3. **`$or` is not supported** (Cassandra CQL has no OR), and unknown operators (e.g.
   `$foo`) throw instead of being ignored — avoiding silent “typo dropped the filter”
   bugs.
4. **`ALLOW FILTERING` is off by default**; set `options.allowFiltering = true` only
   when you mean it. Boolean options must be real booleans: `"false"` (a string from a
   query string or JSON body) throws instead of enabling the option.
5. **Escape hatches `raw()` and `Model.buildBatch` still carry parameters separately.**
   When you run raw CQL, pass values via `params`; avoiding user input in query
   strings remains the caller’s responsibility, as with any parameterized SQL/CQL API.
   Batch statements must each be a single `INSERT` / `UPDATE` / `DELETE` without `;`.

**Payloads like the following never reach the query as raw text — they throw
`CassqlValidationError`:**

```ts
await Stock.find({}, ["price); DROP TABLE stocks; --"]); // ❌ throws CassqlValidationError
new Model("stocks; DROP TABLE users", client);            // ❌ throws CassqlValidationError
await Stock.find({ "a OR 1=1; --": 1 });                  // ❌ throws CassqlValidationError
```

### Operator injection and `strict` mode (on by default)

When operators are enabled, a plain object in a condition or update value is read as an
**operator object**. If request data reached such a position, a client could change the
meaning of the query:

```ts
// app code: change password only if the old one matches
await Users.update({ password: newPw }, { id }, { if: { password: req.body.oldPassword } });
// attacker sends {"oldPassword": {"$ne": "x"}}  ->  ... IF password != ?   (check bypassed)

await Messages.delete({ user_id, msg_id: req.body.msgId });
// attacker sends {"msgId": {"$gte": 0}}  ->  DELETE ... AND msg_id >= ?  (every message deleted)
```

That is why **every Model and builder is `strict` by default** (since 2.0.0): plain operator
objects (`{ $gt: 1 }`, `{ $in: [...] }`, ...), plain update operators (`{ $append: x }`, ...)
and a plain `$token` value throw `CassqlValidationError`; plain values (and driver types such
as `Uuid`, `Long`, `Date`) work as equality.

**Use the trusted `op.*` / `upd.*` helpers for operators.** They build the same operator
objects but mark them with a hidden, symbol-keyed property that JSON can never produce, so
strict mode accepts them and keeps rejecting every look-alike that arrives in a request.
User-controlled fields in the **same call** stay protected:

```ts
import { op, upd } from "@guzelbaspinar/cassql";

const Products = new Model("shop.products", client, logger); // strict by default
await Products.find({
  category: req.body.category,          // {"$ne": ""} sent here throws
  price: op.range({ gte: Number(req.query.min), lte: Number(req.query.max) }),
});

await Users.update(
  { tags: upd.append("vip"), visits: upd.inc(1) },
  { id: req.params.id },                // {"$in": [...]} sent here throws
  { if: { version: op.lt(5) } }
);
```

Values passed to a helper are always bound as `?` parameters (never interpreted), so
`op.gte(req.query.min)` is safe. A copy (`{ ...op.gt(1) }`) is not trusted.

As a last resort, `strict: false` (per call or on the Model) restores the 1.x behaviour of
accepting plain operator objects. It applies to **every** value of that call, so never
combine it with raw request values.

### Using cassql safely with request data

- **`attributes: []` means `SELECT *`.** Do not pass a client-supplied field list without an
  allowlist; an empty array returns every column, sensitive ones included.
- **`conditions: {}` means no `WHERE`.** `find`, `count` and `stream` read the whole table
  (no `ALLOW FILTERING` needed). `update` / `delete` require at least one column condition.
  A condition whose value is `undefined` (`{ id: req.user?.id }`) throws instead of being
  dropped, so it can never widen a query.
- **Empty lists never widen a write:** an empty LWT `if: {}` and an empty
  `delete(..., { columns: [] })` throw instead of becoming an unconditional write / a
  whole-row delete.
- **Mass assignment:** `insert(req.body)` / `update(req.body, ...)` let a client write any
  column (e.g. `is_admin`). Pick fields with an allowlist.
- **`$in` size:** the default cap is 2000 values (`DEFAULT_MAX_IN_LIST_SIZE`). A single large
  `IN` on a partition key can time out a coordinator; when clients can influence it, set
  `maxInListSize` (e.g. `100`) on the Model or per call.
- **`autoPage`** loads the whole result into memory unless bounded by `limit` or
  **`maxRows`** (exceeding `maxRows` rejects with `CassqlValidationError`; the page size is
  capped at `maxRows + 1`, so no page buffers more). For manual paging (`findPage`,
  `stream` with `autoPage: false`) keep `fetchSize` ≤ `maxRows`, otherwise a full page is
  rejected.
- **`bigint` values** must fit a CQL `bigint` (-2^63 .. 2^63-1); anything outside throws
  instead of silently wrapping (e.g. `2n ** 64n + 5n` would have been stored as `5`). For a
  `varint` column pass a `types.Integer`, or enable both `encoding.useBigIntAsLong` and
  `encoding.useBigIntAsVarint` on the driver (then every bigint is left to the driver).
  `encoding.useBigIntAsLong` alone is supported too.
  cassql reads these flags (and `queryOptions.fetchSize`) from `client.options`, so a wrapper
  around the driver client must expose the real client's `options`.
- **`USING TIMESTAMP`** must be a non-negative safe integer or `bigint` (microseconds).
  `NaN`, `Infinity`, negatives and fractions are rejected (the driver would otherwise turn
  them into `0` / `Long.MAX_VALUE`, i.e. lost or undeletable writes).
- **`pageState` from clients:** it is validated (hex string or Buffer) and can never make a
  query return rows outside its own `WHERE` (verified on Cassandra and ScyllaDB), but a
  client can make paging start at a different position. Sign it (e.g. HMAC) if that matters.
- **Exec options from clients:** `consistency` must be a `types.consistencies` value,
  `readTimeout` / `fetchSize` / `maxRows` positive integers and `autoPage` / `isIdempotent`
  booleans; anything else throws. Still, prefer not to pass request data as options at all.
- **Batch statements** should only come from `buildInsert` / `buildUpdate` / `buildDelete`;
  never take a statement's `query` from an external source.
- **Logging:** pass `redactParams` (e.g. `redactAllParams`). With it set, logged errors are
  reduced to `{ name, code }` and the driver message (which can quote a bound value) is left
  out of `CassqlExecutionError.message`. `error.params` and `error.cause` always stay raw.

## Condition (WHERE) syntax

> **Build operators with `op.*`.** Plain equality (`{ symbol: "GARAN" }`) and the `op.*`
> helpers work in the default strict mode. The plain-object form (`{ price: { $gt: 100 } }`)
> is only accepted with `strict: false`. See
> [Security](#operator-injection-and-strict-mode-on-by-default).

`find`, `count`, `stream`, `update`, and `delete` share the same condition shape:

| Form | Helper (strict-safe) | Plain object (`strict: false` only) | Generated CQL |
|---|---|---|---|
| Equality | `{ symbol: 'GARAN' }` | same | `symbol = ?` |
| Equal | `{ symbol: op.eq('GARAN') }` | `{ symbol: { $eq: 'GARAN' } }` | `symbol = ?` |
| Not equal | `{ symbol: op.ne('GARAN') }` | `{ symbol: { $ne: 'GARAN' } }` | `symbol != ?` |
| Comparison | `op.gt(100)` / `op.gte` / `op.lt` / `op.lte` | `{ price: { $gt: 100 } }` | `price > ?` |
| Range on one column | `{ price: op.range({ gte: 100, lte: 200 }) }` | `{ price: { $gte: 100, $lte: 200 } }` | `price >= ? AND price <= ?` |
| IN | `{ id: op.in([1, 2, 3]) }` | `{ id: { $in: [1, 2, 3] } }` | `id IN (?, ?, ?)` |
| CONTAINS (collection) | `{ tags: op.contains('x') }` | `{ tags: { $contains: 'x' } }` | `tags CONTAINS ?` |
| CONTAINS KEY (map) | `{ meta: op.containsKey('k') }` | `{ meta: { $containsKey: 'k' } }` | `meta CONTAINS KEY ?` |
| TOKEN (manual paging) | `{ $token: op.token(['id'], 'gt', [42]) }` | `{ $token: { columns: ['id'], op: '$gt', value: [42] } }` | `TOKEN(id) > TOKEN(?)` (hash order, not key order; pass the last-seen key to continue a scan) |

Multiple column conditions are combined with `AND`. **`$or` is not supported** (not in CQL).

## Methods

### `find(conditions, attributes, options?)`

```ts
const all = await Stock.find({}, []); // all columns, no filter
const bySymbol = await Stock.find({ symbol: "GARAN" }, ["symbol", "price"]);

const byPrice = await Stock.find(
  { symbol: "GARAN", price: op.range({ gte: 1000, lte: 2000 }) },
  ["symbol", "price"],
  {
    orderBy: { column: "trade_date", order: "desc" },
    limit: 100,
    perPartitionLimit: 10,
    distinct: false,
    allowFiltering: false, // default
  }
);
```

`orderBy` accepts three shapes:

```ts
{ orderBy: { column: "date", order: "desc" } }
{ orderBy: { column: ["date", "id"], order: "desc" } } // same direction, multiple columns
{ orderBy: [{ column: "date", order: "desc" }, { column: "id", order: "asc" }] } // per-column direction
```

`orderBy: []` means no `ORDER BY`; `{ column: [] }` throws.

### `findOne(conditions, attributes, options?)`

Same as `find` with `limit: 1`; returns the first row or `null`.

### `findPage(conditions, attributes, options?)`

Same as `find`, plus the driver paging token (`pageState`) for manual pagination:

```ts
const page1 = await Stock.findPage({}, [], { fetchSize: 50 });
const page2 = await Stock.findPage({}, [], { fetchSize: 50, pageState: page1.pageState });
```

To load every page automatically in one call, pass `autoPage: true` with `fetchSize` on `find` or `raw` (cassql follows `pageState` until done). Add `maxRows` to cap how many rows may be buffered — the call rejects with `CassqlValidationError` once it is exceeded. `stream` follows every page by default; with `autoPage: false` it reads a single page (see below).

### `count(conditions, options?)`

```ts
const total = await Stock.count({ symbol: "GARAN" });
```

### `stream(conditions, attributes, onRead, onEnd?, options?)`

Process rows one at a time without buffering the full result set. `onRead` is awaited
before the next row is read (an async callback never runs concurrently). If `onRead`
throws, the stream is destroyed — no further pages are fetched — and `stream` rejects with
that same error:

```ts
await Stock.stream(
  { price: op.gt(50) },
  ["symbol", "price"],
  async (row) => console.log(row),
  () => console.log("done"),
  { orderBy: { column: "trade_date", order: "desc" }, limit: 1000 }
);
```

`stream` accepts the same exec options as `find` (`consistency`, `fetchSize`, `readTimeout`,
`isIdempotent`, `pageState`, `maxRows`), validated the same way. With `maxRows`, reading more
rows rejects with `CassqlValidationError` (and stops the stream). With `autoPage: false` only
one page (`fetchSize` rows, starting at `pageState`) is streamed, and the promise resolves to
the next `{ pageState }` (`{}` in the default auto-paging mode):

```ts
const { pageState } = await Stock.stream({ symbol: "GARAN" }, [], onRead, undefined, { fetchSize: 100, autoPage: false });
await Stock.stream({ symbol: "GARAN" }, [], onRead, undefined, { fetchSize: 100, autoPage: false, pageState });
```

### `insert(data, options?)`

```ts
await Stock.insert({ symbol: "GARAN", price: 1500.0, quantity: 20 });

// Lightweight transaction (IF NOT EXISTS)
const { applied, existing } = await Stock.insert(
  { symbol: "GARAN" },
  { ifNotExists: true }
);

// Insert only if the row does not exist; throws CassqlNotAppliedError when it does.
// insertOrThrow always sends IF NOT EXISTS (a lightweight transaction), so it cannot be
// combined with using.timestamp (rejected client-side); using.ttl works.
await Stock.insertOrThrow({ symbol: "GARAN" }); // -> CassqlNotAppliedError if it exists

// TTL / TIMESTAMP
await Stock.insert({ symbol: "GARAN" }, { using: { ttl: 3600, timestamp: Date.now() * 1000 } });
```

### `update(updateFields, conditions, options?)`

```ts
await Stock.update({ price: 1200.0, quantity: 15 }, { symbol: "GARAN" });

// Collection updates (upd.* helpers are accepted in the default strict mode)
await Model2.update({ tags: upd.append("new-tag") }, { id: 1 });        // list: append
await Model2.update({ tags: upd.prepend("first") }, { id: 1 });         // list: prepend
await Model2.update({ tagSet: upd.add("x") }, { id: 1 });               // set: add (one element or an array)
await Model2.update({ tagSet: upd.remove("x") }, { id: 1 });            // set/list: remove (one element or an array)
await Model2.update({ attrs: upd.add({ color: "red" }) }, { id: 1 });   // map: merge entries
await Model2.update({ attrs: upd.mapSet("color", "red") }, { id: 1 });  // map[key] = value
await Model2.update({ items: upd.listSetIndex(0, "x") }, { id: 1 });    // list[0] = x

// Write an object literally even if it looks like an operator object
await Model2.update({ meta: upd.raw({ $append: "literal" }) }, { id: 1 });

// Counter column
await Counters.update({ hits: upd.inc(1) }, { id: 1 });   // +1
await Counters.update({ hits: upd.inc(-1) }, { id: 1 });  // -1

// Plain-object form ({ tags: { $append: "x" } }) still works with { strict: false }

// TTL / IF EXISTS / column-level IF (lightweight transaction)
await Stock.update({ price: 100 }, { id: 1 }, { using: { ttl: 60 } });
await Stock.update({ price: 100 }, { id: 1 }, { ifExists: true });
const { applied } = await Stock.update({ price: 100 }, { id: 1 }, { if: { price: 90 } });
```

### `delete(conditions, options?)`

```ts
await Stock.delete({ symbol: "GARAN" });
await Stock.delete({ id: op.in([4, 5, 6]) });

// Delete specific columns or collection elements (an empty `columns: []` throws;
// omit `columns` to delete the whole row)
await Model2.delete({ id: 1 }, { columns: ["price", { column: "attrs", key: "color" }] });

// USING TIMESTAMP / IF EXISTS / IF
await Stock.delete({ id: 1 }, { timestamp: Date.now() * 1000 });
await Stock.delete({ id: 1 }, { ifExists: true });
```

### `BATCH` — atomic and non-atomic multi-statement execution

```ts
import { Model } from "@guzelbaspinar/cassql";

const insertStmt = Stock.buildInsert({ symbol: "GARAN" });
const updateStmt = OtherModel.buildUpdate({ v: 2 }, { id: 1 });

// LOGGED batch (default: cross-partition atomicity, slower)
await Model.batchExecute(cassClient.client, [insertStmt, updateStmt]);

// Exec options: consistency, readTimeout and isIdempotent apply to a batch (validated)

// UNLOGGED batch (no atomicity guarantee; faster — preferred for single partition)
await Model.batchExecute(cassClient.client, [insertStmt, updateStmt], { type: "unlogged" });

// Conditional (LWT) batch: check `applied` (false when an IF did not hold; `existing` then
// lists the rows the server returned, one per conditional statement, with current values)
const { applied } = await Model.batchExecute(cassClient.client, [
  Stock.buildUpdate({ price: 100 }, { symbol: "GARAN" }, { if: { price: 90 } }),
]);
```

### Raw CQL (escape hatch)

```ts
const rows = await Stock.raw(
  "SELECT release_version FROM system.local WHERE key = ?",
  ["local"]
);
```

> Even with `raw()`, always pass values via `params`; never concatenate user input
> into the query string.

## Error types

| Class | When it is thrown |
|---|---|
| `CassqlValidationError` | Invalid identifier, empty object, wrong type, caller mistake, etc. |
| `CassqlUnsupportedError` | Unsupported CQL feature requested (`$or`, unknown operator, etc.) |
| `CassqlExecutionError` | Driver-level query failure (`error.query`, `error.params`, `error.cause`) |
| `CassqlNotAppliedError` | LWT not applied (e.g. `insertOrThrow` when `IF ...` fails) |

> **Sensitive data warning:** `CassqlExecutionError.params` (and the internal `stream`/
> `batch` error logs) carry the **raw bound values** sent to Cassandra — this can include
> passwords, PII, or other sensitive fields from your application. If you log these errors
> as-is, or forward them to an external error tracker (Sentry, Datadog, etc.), redact
> sensitive fields first. `Model`'s constructor accepts an optional `redactParams` option
> that is applied only to what gets logged via its `Logger`. When it is set, the logged
> driver error is reduced to `{ name, code }` and the driver's message — which can quote a
> bound value, e.g. `Expected Number, obtained 'secret'` — is left out of the error's
> `message`. The error object's own `.params` and `.cause` are intentionally left
> unredacted so they stay useful for debugging:
>
> ```ts
> const Stock = new Model("market.stocks", cassClient.client, console, {
>   redactParams: (params) => params.map(() => "***"),
> });
> ```
>
> `Model.batchExecute(client, statements, options, logger, redactParams)` accepts the same
> hook as its optional fifth argument for logging batch failures.

## Module systems

cassql is published with an `exports` map plus `main` / `module` / `types`, so:

- **ESM:** `import { Model } from "@guzelbaspinar/cassql"` (`dist/index.js` + `dist/index.d.ts`)
- **CommonJS:** `const { Model } = require("@guzelbaspinar/cassql")` (`dist/index.cjs` + `dist/index.d.cts`)
- **TypeScript:** full types in both setups

## Development

```bash
npm install
npm run build         # dist/ (ESM + CJS + .d.ts / .d.cts)
npm test              # vitest unit tests (mock client; no live Cassandra)
npm run test:coverage # tests + coverage; ≥98% thresholds on src (vitest.config.ts)
npm run verify        # build + CJS/ESM shape checks + test:coverage (runs on prepublishOnly)
```

## License

MIT
