/**
 * Live verification of the security findings (tests/security/secNN) against a real Cassandra / ScyllaDB.
 *
 *   CASSQL_LIVE=127.0.0.1:9043 [CASSQL_LIVE_DC=datacenter1] [CASSQL_LIVE_OUT=/path/evidence.json] \
 *     npx vitest run -c tests/security/live/vitest.config.ts
 *
 * Skipped unless CASSQL_LIVE is set. Touches ONLY the keyspace `security`
 * (CREATE KEYSPACE IF NOT EXISTS + DROP/CREATE of its own tables).
 *
 * The "2.1.0" block covers the findings of the cassql-tester live run against 2.0.0.
 *
 * POST-FIX (2.0.0) expectations: every finding is either rejected client-side (nothing
 * reaches the driver) or behaves correctly on the server. `strict` is on by default (2.0.0);
 * the SEC-01 "opt-out" cases intentionally show what `strict: false` still allows.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { writeFileSync } from "node:fs";
import { inspect } from "node:util";
import cassandra from "cassandra-driver";
import { Model, CassqlExecutionError, CassqlValidationError, op, upd } from "../../../src/index";

const LIVE = process.env.CASSQL_LIVE;
const KS = "security";
const J = <T = any>(s: string): T => JSON.parse(s);

type Evidence = { id: string; scenario: string; calls: { query: string; params: unknown[] }[]; outcome: unknown };
const evidence: Evidence[] = [];
const lastEvidence = (): Evidence => evidence[evidence.length - 1] as Evidence;

let real: cassandra.Client;
let calls: { query: string; params: unknown[] }[] = [];

/** Wraps the real driver client so every query cassql sends is recorded verbatim. */
function recording(c: cassandra.Client) {
  return {
    execute: (q: string, p: unknown[], o: unknown) => {
      calls.push({ query: q, params: p });
      return c.execute(q, p as any, o as any);
    },
    batch: (qs: { query: string; params: unknown[] }[], o: unknown) => {
      for (const x of qs) calls.push(x);
      return c.batch(qs as any, o as any);
    },
    stream: (q: string, p: unknown[], o: unknown) => {
      calls.push({ query: q, params: p });
      return c.stream(q, p as any, o as any);
    },
  } as unknown as cassandra.Client;
}

const serialize = (v: unknown) =>
  v === undefined ? null : JSON.parse(
    JSON.stringify(v, (_k, x) =>
      typeof x === "bigint" ? `${x}n` : x instanceof Error ? { name: x.name, message: x.message } : x
    )
  );

async function record<T>(id: string, scenario: string, fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: Error }> {
  calls = [];
  let outcome: { ok: true; value: T } | { ok: false; error: Error };
  try {
    outcome = { ok: true, value: await fn() };
  } catch (error) {
    outcome = { ok: false, error: error as Error };
  }
  const shown = outcome.ok
    ? { ok: true, value: serialize(outcome.value) }
    : {
        ok: false,
        error: (outcome.error as any)?.cause
          ? `${outcome.error.name}: ${outcome.error.message} | cause: ${(outcome.error as any).cause?.message}`
          : `${outcome.error.name}: ${outcome.error.message}`,
      };
  evidence.push({ id, scenario, calls: serialize(calls), outcome: shown });
  return outcome;
}

const q = (cql: string, params: unknown[] = []) => real.execute(cql, params as any, { prepare: true });
const one = async (cql: string, params: unknown[] = []) => (await q(cql, params)).first();

describe.skipIf(!LIVE)(`live Cassandra (${LIVE}) — keyspace "${KS}"`, () => {
  let M: (table: string, logger?: any, opts?: any) => Model;

  beforeAll(async () => {
    real = new cassandra.Client({
      contactPoints: [LIVE as string],
      localDataCenter: process.env.CASSQL_LIVE_DC ?? "datacenter1",
    });
    await real.connect();
    const ver = await one("SELECT release_version FROM system.local");
    const scylla = await one("SELECT version FROM system.versions").catch(() => null);
    evidence.push({
      id: "ENV",
      scenario: "server version",
      calls: [],
      outcome: scylla ? `ScyllaDB ${scylla.version} (CQL ${ver?.release_version})` : `Cassandra ${ver?.release_version}`,
    });

    // NetworkTopologyStrategy works on Cassandra and on ScyllaDB (whose tablet-based keyspaces
    // reject SimpleStrategy).
    const dc = process.env.CASSQL_LIVE_DC ?? "datacenter1";
    await real.execute(
      `CREATE KEYSPACE IF NOT EXISTS ${KS} WITH replication = {'class': 'NetworkTopologyStrategy', '${dc}': 1}`
    );
    const tables: Record<string, string> = {
      users: "id int PRIMARY KEY, username text, password text, age int, roles set<text>, prefs map<text,text>",
      sessions: "user_id int, session_token text, PRIMARY KEY (user_id, session_token)",
      api_keys: "key_id text PRIMARY KEY, owner text",
      messages: "user_id int, msg_id int, body text, PRIMARY KEY (user_id, msg_id)",
      counters: "id int PRIMARY KEY, hits counter",
      ts_cells: "id int PRIMARY KEY, v text",
      big: "pk int, ck int, v text, PRIMARY KEY (pk, ck)",
      nonreserved: "id int PRIMARY KEY, key text, timestamp text, ttl text, values text, exists text, filtering text, counter text",
      tenant_data: "tenant text, id int, secret text, PRIMARY KEY (tenant, id)",
      bigints: "id int PRIMARY KEY, bi bigint, lb list<bigint>, mb map<text,bigint>, tags set<text>",
    };
    for (const [t, def] of Object.entries(tables)) {
      await real.execute(`DROP TABLE IF EXISTS ${KS}.${t}`);
      await real.execute(`CREATE TABLE ${KS}.${t} (${def})`);
    }
    const rc = recording(real);
    M = (table, logger, opts) => new Model(`${KS}.${table}`, rc, logger, opts);

    // seed
    await q(`INSERT INTO ${KS}.users (id, username, password, age, roles, prefs) VALUES (?, ?, ?, ?, ?, ?)`, [
      1, "alice", "correct-horse", 30, ["user", "admin"], { theme: "dark" },
    ]);
    for (let i = 2; i <= 20; i++) await q(`INSERT INTO ${KS}.users (id, username, password) VALUES (?, ?, ?)`, [i, `u${i}`, `p${i}`]);
    await q(`INSERT INTO ${KS}.sessions (user_id, session_token) VALUES (?, ?)`, [1, "secret-session-token-9f2c"]);
    for (const k of ["k-7731", "k-9142", "k-0005"]) await q(`INSERT INTO ${KS}.api_keys (key_id, owner) VALUES (?, ?)`, [k, "owner"]);
    for (let i = 0; i < 50; i++) await q(`INSERT INTO ${KS}.messages (user_id, msg_id, body) VALUES (?, ?, ?)`, [1, i, `m${i}`]);
    for (let i = 0; i < 500; i++) await q(`INSERT INTO ${KS}.big (pk, ck, v) VALUES (?, ?, ?)`, [1, i, `v${i}`]);
    for (const tenant of ["A", "B"]) {
      for (let i = 0; i < 10; i++) {
        await q(`INSERT INTO ${KS}.tenant_data (tenant, id, secret) VALUES (?, ?, ?)`, [tenant, i, `${tenant}-secret-${i}`]);
      }
    }
  });

  afterAll(async () => {
    if (process.env.CASSQL_LIVE_OUT) writeFileSync(process.env.CASSQL_LIVE_OUT, JSON.stringify(evidence, null, 2));
    // Long.MAX-timestamped cells (SEC-04) can only be removed by dropping the table.
    await real?.execute(`DROP TABLE IF EXISTS ${KS}.ts_cells`).catch(() => {});
    await real?.shutdown();
  });

  // Rejected client-side: nothing may reach the driver.
  async function expectRejectedLocally(id: string, scenario: string, fn: () => Promise<unknown>) {
    const o = await record(id, scenario, fn);
    expect(o.ok).toBe(false);
    if (!o.ok) expect(o.error).toBeInstanceOf(CassqlValidationError);
    expect(calls).toHaveLength(0);
  }

  // ------------------------------------------------------------------ SEC-01
  describe("SEC-01 operator injection", () => {
    // strict is the default since 2.0.0. These document what an explicit opt-out
    // (strict: false) still does on a real server when request JSON reaches it.
    describe("opt-out mode (strict: false)", () => {
      const U = (t: string) => M(t, undefined, { strict: false });
      it("LWT: IF password != ? applies the update without knowing the old password", async () => {
        const Users = U("users");
        const baseline = await record("SEC-01", "LWT baseline: wrong old password as plain string", () =>
          Users.update({ password: "pwned" }, { id: 1 }, { if: { password: "wrong-guess" } })
        );
        expect(baseline.ok && baseline.value.applied).toBe(false);
        const attack = await record("SEC-01", 'LWT attack (strict: false): old password = {"$ne":"wrong-guess"}', () =>
          Users.update({ password: "pwned" }, { id: 1 }, { if: { password: J('{"$ne":"wrong-guess"}') } })
        );
        expect(attack.ok && attack.value.applied).toBe(true);
        await q(`UPDATE ${KS}.users SET password = 'correct-horse' WHERE id = 1`);
      });

      it("clustering: session_token = {$gt:''} returns a session without knowing the token", async () => {
        const attack = await record("SEC-01", 'session lookup attack (strict: false): session_token = {"$gt":""}', () =>
          U("sessions").findOne({ user_id: 1, session_token: J('{"$gt":""}') })
        );
        expect(attack.ok && (attack.value as any)?.session_token).toBe("secret-session-token-9f2c");
      });
    });

    describe("default (strict) mode — the fix", () => {
      const S = (t: string) => M(t); // no options: strict is the default

      it("LWT {$ne} is rejected before reaching Cassandra; the password is unchanged", async () => {
        await expectRejectedLocally("SEC-01", 'strict LWT: old password = {"$ne":"wrong-guess"}', () =>
          S("users").update({ password: "pwned" }, { id: 1 }, { if: { password: J('{"$ne":"wrong-guess"}') } })
        );
        expect((await one(`SELECT password FROM ${KS}.users WHERE id = 1`))?.password).toBe("correct-horse");
      });

      it("legitimate equality LWT still works in strict mode", async () => {
        const o = await record("SEC-01", "strict LWT with the correct old password (plain string)", () =>
          S("users").update({ password: "new-pass" }, { id: 1 }, { if: { password: "correct-horse" } })
        );
        expect(o.ok && o.value.applied).toBe(true);
        await q(`UPDATE ${KS}.users SET password = 'correct-horse' WHERE id = 1`);
      });

      it("session $gt, key $in, range delete, IN update/delete, $remove, $mapSet and $token are rejected", async () => {
        await expectRejectedLocally("SEC-01", 'strict: session_token = {"$gt":""}', () =>
          S("sessions").findOne({ user_id: 1, session_token: J('{"$gt":""}') })
        );
        await expectRejectedLocally("SEC-01", 'strict: key_id = {"$in":[...]}', () =>
          S("api_keys").find({ key_id: J('{"$in":["k-0005","k-0006"]}') })
        );
        await expectRejectedLocally("SEC-01", 'strict: delete msg_id = {"$gte":0}', () =>
          S("messages").delete({ user_id: 2, msg_id: J('{"$gte":0}') })
        );
        await expectRejectedLocally("SEC-01", 'strict: update id = {"$in":[2,3]}', () =>
          S("users").update({ username: "hijacked" }, { id: J('{"$in":[2,3]}') })
        );
        await expectRejectedLocally("SEC-01", 'strict: roles = {"$remove":["user"]}', () =>
          S("users").update({ roles: J('{"$remove":["user"]}') }, { id: 1 })
        );
        await expectRejectedLocally("SEC-01", 'strict: prefs = {"$mapSet":{...}}', () =>
          S("users").update({ prefs: J('{"$mapSet":{"key":"role","value":"admin"}}') }, { id: 1 })
        );
        await expectRejectedLocally("SEC-01", "strict: injected $token", () =>
          S("users").find(J('{"$token":{"columns":["id"],"op":"$gte","value":[0]}}'), ["id"])
        );
        const row = await one(`SELECT roles, prefs FROM ${KS}.users WHERE id = 1`);
        expect([...(row?.roles ?? [])].sort()).toEqual(["admin", "user"]);
        expect(row?.prefs?.role).toBeUndefined();
      });

      it("trusted op.* / upd.* helpers run on the server while request look-alikes are refused", async () => {
        // app-built range on a clustering column + attacker-controlled user_id (plain value only)
        const msgs = await record("SEC-01", "strict: messages user_id=2 AND msg_id = op.range({gte:0,lt:5})", () =>
          S("messages").find({ user_id: 2, msg_id: op.range({ gte: 0, lt: 5 }) }, ["msg_id"])
        );
        expect(msgs.ok).toBe(true);
        expect(calls[0]?.query).toBe(`SELECT msg_id FROM ${KS}.messages WHERE user_id = ? AND msg_id >= ? AND msg_id < ?`);

        const tokenPage = await record("SEC-01", "strict: { $token: op.token(['id'], 'gt', [0]) }", () =>
          S("users").find({ $token: op.token(["id"], "gt", [0]) }, ["id"])
        );
        expect(tokenPage.ok).toBe(true);

        const lwt = await record("SEC-01", "strict: LWT if password = 'correct-horse' + upd.add(roles)", () =>
          S("users").update({ roles: upd.add(["auditor"]) }, { id: 1 }, { if: { password: op.eq("correct-horse") } })
        );
        expect(lwt.ok && lwt.value.applied).toBe(true);
        expect([...((await one(`SELECT roles FROM ${KS}.users WHERE id = 1`))?.roles ?? [])].sort()).toEqual([
          "admin",
          "auditor",
          "user",
        ]);
        await q(`UPDATE ${KS}.users SET roles = roles - {'auditor'} WHERE id = 1`);

        await expectRejectedLocally("SEC-01", 'strict: same call with an attacker {"$gte":0} instead of op.range', () =>
          S("messages").find({ user_id: 2, msg_id: J('{"$gte":0}') }, ["msg_id"])
        );
      });

      it("maxInListSize: a 2000-key IN is refused locally instead of timing out the coordinator", async () => {
        const guesses = Array.from({ length: 2000 }, (_, i) => `k-${String(i).padStart(4, "0")}`);
        await expectRejectedLocally("SEC-01", "maxInListSize: 100 with a 2000-value $in", () =>
          M("api_keys", undefined, { strict: false, maxInListSize: 100 }).find({ key_id: { $in: guesses } as any }, ["key_id"])
        );
      });
    });

    it("server limits are unchanged: != / non-key ranges are still rejected by Cassandra", async () => {
      const ne = await record("SEC-01", 'strict: false: username = {"$ne":""}', () =>
        M("users", undefined, { strict: false }).find({ username: J('{"$ne":""}') }, ["id"])
      );
      expect(ne.ok).toBe(false);
    });
  });

  // ------------------------------------------------------------------ SEC-02
  it("SEC-02: with redactParams, neither err.message nor the log contains the bound value", async () => {
    const SECRET = "hunter2-S3CRET";
    const logged: unknown[] = [];
    const logger = { info() {}, warn() {}, error: (...a: unknown[]) => logged.push(a) };
    const Users = M("users", logger, { redactParams: (p: unknown[]) => p.map(() => "***") });
    const o = await record("SEC-02", "update int column `age` with a string, redactParams configured", () =>
      Users.update({ age: SECRET as any }, { id: 2 })
    );
    expect(o.ok).toBe(false);
    if (!o.ok) {
      expect(o.error).toBeInstanceOf(CassqlExecutionError);
      expect(o.error.message).not.toContain(SECRET);
      expect(String((o.error as any).cause?.message)).toContain(SECRET); // documented: .cause stays raw
    }
    const dump = inspect(logged, { depth: 10 });
    lastEvidence().outcome = { ...(lastEvidence().outcome as object), loggedContainsSecret: dump.includes(SECRET) };
    expect(dump).not.toContain(SECRET);
  });

  // ------------------------------------------------------------------ SEC-03
  it('SEC-03: allowFiltering: "false" is rejected; allowFiltering: true still works', async () => {
    await expectRejectedLocally("SEC-03", 'find username=\'u3\' with allowFiltering: "false" (string)', () =>
      M("users").find({ username: "u3" }, ["id"], { allowFiltering: "false" as any })
    );
    const ok = await record("SEC-03", "find username='u3' with allowFiltering: true", () =>
      M("users").find({ username: "u3" }, ["id"], { allowFiltering: true })
    );
    expect(ok.ok && (ok.value as any[]).map((r) => r.id)).toEqual([3]);
  });

  // ------------------------------------------------------------------ SEC-04
  describe("SEC-04 USING TIMESTAMP validation", () => {
    it("NaN / Infinity / negative / fractional / unsafe timestamps never reach Cassandra", async () => {
      const T = M("ts_cells");
      for (const [label, ts] of [
        ["JSON 1e400 (Infinity)", JSON.parse("1e400")],
        ["NaN", Number.NaN],
        ["-1", -1],
        ["1.5", 1.5],
        ["2**60", 2 ** 60],
      ] as const) {
        await expectRejectedLocally("SEC-04", `insert USING TIMESTAMP ${label}`, () =>
          T.insert({ id: 1, v: "zombie" }, { using: { timestamp: ts } })
        );
      }
      await expectRejectedLocally("SEC-04", "delete USING TIMESTAMP Number('abc')", () =>
        T.delete({ id: 1 }, { timestamp: Number("abc") })
      );
      expect(await one(`SELECT v FROM ${KS}.ts_cells WHERE id = 1`)).toBeNull();
    });

    it("a valid bigint timestamp is written exactly", async () => {
      const ts = 1_700_000_000_000_000n;
      const o = await record("SEC-04", "insert USING TIMESTAMP 1700000000000000n", () =>
        M("ts_cells").insert({ id: 2, v: "ok" }, { using: { timestamp: ts } })
      );
      expect(o.ok).toBe(true);
      expect(String((await one(`SELECT WRITETIME(v) AS wt FROM ${KS}.ts_cells WHERE id = 2`))?.wt)).toBe(String(ts));
    });
  });

  // ------------------------------------------------------------------ SEC-05
  describe("SEC-05 LIMIT binding", () => {
    it("library LIMIT / PER PARTITION LIMIT are bound and honoured by the server", async () => {
      const o = await record("SEC-05", "find({pk:1}, perPartitionLimit 3, limit 2)", () =>
        M("big").find({ pk: 1 }, ["ck"], { perPartitionLimit: 3, limit: 2 })
      );
      expect(calls[0]?.query).toMatch(/PER PARTITION LIMIT \? LIMIT \?$/);
      expect(o.ok && (o.value as any[]).length).toBe(2);
    });

    it("1e21 / 0 / 2^31 are rejected locally", async () => {
      for (const limit of [1e21, 0, 2 ** 31]) {
        await expectRejectedLocally("SEC-05", `find limit=${limit}`, () => M("big").find({ pk: 1 }, ["ck"], { limit }));
      }
    });

    it("distinct limits share one server-side prepared statement", async () => {
      const count = async () => Number((await one("SELECT COUNT(*) AS c FROM system.prepared_statements"))?.c ?? 0);
      const available = await count().then(() => true, () => false);
      if (!available) {
        evidence.push({ id: "SEC-05", scenario: "system.prepared_statements", calls: [], outcome: "not available on this server (check skipped)" });
        return;
      }
      await M("big").find({ pk: 1 }, ["v"], { limit: 1 }); // prime
      const before = await count();
      const base = 100_000 + Math.floor(Math.random() * 1_000_000);
      for (let i = 0; i < 25; i++) await M("big").find({ pk: 1 }, ["v"], { limit: base + i });
      const after = await count();
      evidence.push({ id: "SEC-05", scenario: "system.prepared_statements delta after 25 distinct limits", calls: [], outcome: { before, after, delta: after - before } });
      expect(after - before).toBeLessThanOrEqual(1);
    });
  });

  // ------------------------------------------------------------------ SEC-06
  describe("SEC-06 stream", () => {
    it("async onRead runs strictly one row at a time with the real driver stream", async () => {
      let active = 0;
      let maxActive = 0;
      let n = 0;
      const o = await record("SEC-06", "stream 500 rows, fetchSize 50, async onRead (1 ms)", () =>
        M("big").stream({ pk: 1 }, ["ck"], async () => {
          n++;
          active++;
          maxActive = Math.max(maxActive, active);
          await new Promise((r) => setTimeout(r, 1));
          active--;
        }, undefined, { fetchSize: 50 })
      );
      lastEvidence().outcome = { ok: o.ok, rows: n, maxActive };
      expect(o.ok).toBe(true);
      expect(n).toBe(500);
      expect(maxActive).toBe(1);
    });

    it("a throwing onRead stops paging, is not logged and rejects with the callback error", async () => {
      let invoked = 0;
      const logged: unknown[] = [];
      const logger = { info() {}, warn() {}, error: (...a: unknown[]) => logged.push(a) };
      const boom = new Error("onRead failed");
      const o = await record("SEC-06", "stream 500 rows, fetchSize 50, onRead always throws", () =>
        M("big", logger).stream({ pk: 1 }, ["ck"], async () => {
          invoked++;
          throw boom;
        }, undefined, { fetchSize: 50 })
      );
      await new Promise((r) => setTimeout(r, 1500));
      lastEvidence().outcome = {
        rejectedWith: o.ok ? null : `${o.error.name}: ${o.error.message}`,
        onReadInvocations: invoked,
        loggerErrorCalls: logged.length,
      };
      expect(o.ok).toBe(false);
      if (!o.ok) expect(o.error).toBe(boom);
      expect(invoked).toBe(1);
      expect(logged).toHaveLength(0);
    });
  });

  // ------------------------------------------------------------------ SEC-07
  describe("SEC-07 batch options", () => {
    it('type "LOGGED" is rejected locally; "counter" batches still work', async () => {
      const stmt = M("counters").buildUpdate({ hits: { $inc: 1 } }, { id: 1 }, { strict: false });
      await expectRejectedLocally("SEC-07", 'batchExecute(counter stmt, { type: "LOGGED" })', () =>
        Model.batchExecute(recording(real), [stmt], { type: "LOGGED" as any })
      );
      const counter = await record("SEC-07", 'batchExecute(counter stmt, { type: "counter" })', () =>
        Model.batchExecute(recording(real), [stmt], { type: "counter" })
      );
      expect(counter.ok).toBe(true);
    });

    it("using.timestamp is applied by batchExecute", async () => {
      const stmt = M("ts_cells").buildInsert({ id: 50, v: "batched" });
      const o = await record("SEC-07", "batchExecute(insert, { using: { timestamp: 1000 } })", () =>
        Model.batchExecute(recording(real), [stmt], { using: { timestamp: 1000 } })
      );
      expect(o.ok).toBe(true);
      const wt = String((await one(`SELECT WRITETIME(v) AS wt FROM ${KS}.ts_cells WHERE id = 50`))?.wt);
      evidence.push({ id: "SEC-07", scenario: "WRITETIME after batch with using.timestamp=1000", calls: [], outcome: wt });
      expect(wt).toBe("1000");
    });
  });

  // ------------------------------------------------------------------ SEC-08
  it("SEC-08: autoPage stops at maxRows instead of buffering everything", async () => {
    let executes = 0;
    const counting = {
      ...recording(real),
      execute: (qq: string, p: unknown[], o: unknown) => {
        executes++;
        return real.execute(qq, p as any, o as any);
      },
    } as unknown as cassandra.Client;
    const o = await record("SEC-08", "find({pk:1}, autoPage, fetchSize 10, maxRows 100) on 500 rows", () =>
      new Model(`${KS}.big`, counting).find({ pk: 1 }, ["ck"], { autoPage: true, fetchSize: 10, maxRows: 100 })
    );
    lastEvidence().outcome = { rejected: !o.ok, error: o.ok ? null : o.error.name, roundTrips: executes };
    expect(o.ok).toBe(false);
    if (!o.ok) expect(o.error).toBeInstanceOf(CassqlValidationError);
    expect(executes).toBeLessThanOrEqual(11);
  });

  // ------------------------------------------------------------------ SEC-09
  it("SEC-09: smuggled / non-DML batch statements are rejected locally", async () => {
    const smuggle = { query: `INSERT INTO ${KS}.ts_cells (id, v) VALUES (?, ?); DROP TABLE ${KS}.users`, params: [60, "x"] };
    await expectRejectedLocally("SEC-09", "batchExecute([INSERT …; DROP TABLE users])", () =>
      Model.batchExecute(recording(real), [smuggle])
    );
    await expectRejectedLocally("SEC-09", "Model.buildBatch([INSERT …; DROP TABLE users])", async () => Model.buildBatch([smuggle]));
    await expectRejectedLocally("SEC-09", "batchExecute([SELECT …])", () =>
      Model.batchExecute(recording(real), [{ query: `SELECT * FROM ${KS}.users`, params: [] }])
    );
  });

  // ------------------------------------------------------------------ SEC-11
  it("SEC-11: every word the server reserves is rejected by cassql; non-reserved names are usable", async () => {
    // cassql's list (src/util/identifiers.ts): Cassandra-docs reserved words ∪ what servers reject.
    const LIST = [
      "add", "allow", "alter", "and", "ann", "apply", "asc", "authorize", "batch", "begin", "by",
      "cast", "columnfamily", "concurrency", "create", "default", "delete", "desc", "describe", "drop", "entries", "execute",
      "from", "full", "grant", "if", "in", "index", "infinity", "insert", "into", "is",
      "keyspace", "limit", "materialized", "mbean", "mbeans", "modify", "nan", "norecursive",
      "not", "null", "of", "on", "or", "order", "primary", "rename", "replace", "revoke",
      "schema", "scylla_timeuuid_list_index", "select", "set", "table", "to", "token", "truncate", "unlogged", "unset",
      "update", "use", "using", "view", "where", "with",
    ];
    // Other CQL keywords (non-reserved in Cassandra) — a server that reserves any of them would
    // reveal a gap in cassql's list.
    const OTHER = [
      "key", "ttl", "timestamp", "values", "exists", "filtering", "counter", "keyspaces", "distinct",
      "json", "count", "writetime", "static", "frozen", "list", "map", "tuple", "type", "function",
      "like", "between", "contains", "group", "per", "partition", "user", "users",
      "role", "roles", "password", "login", "superuser", "custom", "trigger", "aggregate", "options",
      "clustering", "compact", "storage", "input", "returns", "language", "called", "initcond",
      "sfunc", "stype", "finalfunc", "deterministic", "monotonic", "mask", "unmask", "vector",
      "service", "level", "bypass", "cache", "describe_x", "permissions", "access", "datacenters",
    ];
    const serverRejected: string[] = [];
    const serverAcceptedFromList: string[] = [];
    for (const w of [...LIST, ...OTHER]) {
      try {
        await real.execute(`CREATE TABLE ${KS}.rw_probe (id int PRIMARY KEY, ${w} text)`);
        await real.execute(`DROP TABLE ${KS}.rw_probe`);
        if (LIST.includes(w)) serverAcceptedFromList.push(w);
      } catch {
        serverRejected.push(w);
      }
    }
    for (const w of LIST) expect(() => M("users").buildUpdate({ [w]: 1 }, { id: 1 }), w).toThrow(CassqlValidationError);
    evidence.push({
      id: "SEC-11",
      scenario: "reserved-word check against this server",
      calls: [],
      outcome: { serverReservedButAllowedByCassql: serverRejected.filter((w) => !LIST.includes(w)), cassqlListButAcceptedByServer: serverAcceptedFromList },
    });
    // Safety property: cassql never emits a word this server would parse as a keyword.
    expect(serverRejected.filter((w) => !LIST.includes(w))).toEqual([]);

    const o = await record("SEC-11", 'find({}, ["key","timestamp","ttl","values","exists","filtering","counter"])', () =>
      M("nonreserved").find({}, ["key", "timestamp", "ttl", "values", "exists", "filtering", "counter"])
    );
    expect(o.ok).toBe(true);
  }, 300_000);

  // ------------------------------------------------------------------ pageState
  describe("pageState tampering (cross-tenant paging)", () => {
    const T = () => M("tenant_data");
    const onlyTenant = (rows: any[], tenant: string) => rows.every((r) => r.tenant === tenant);

    it("a pageState from tenant A's query never yields A's rows in tenant B's query", async () => {
      const a = await T().findPage({ tenant: "A" }, ["tenant", "id", "secret"], { fetchSize: 3 });
      expect(a.pageState).toBeTruthy();
      const o = await record("PAGESTATE", "findPage(tenant B) with tenant A's pageState", () =>
        T().findPage({ tenant: "B" }, ["tenant", "id", "secret"], { fetchSize: 3, pageState: a.pageState })
      );
      lastEvidence().outcome = o.ok
        ? { ok: true, rows: (o.value as any).rows.map((r: any) => `${r.tenant}:${r.id}`) }
        : { ok: false, error: `${o.error.name}: ${o.error.message}` };
      if (o.ok) expect(onlyTenant((o.value as any).rows, "B")).toBe(true);
    });

    it("a full-scan pageState never yields other tenants' rows in a single-tenant query", async () => {
      const scan = await T().findPage({}, ["tenant", "id"], { fetchSize: 13 });
      expect(scan.pageState).toBeTruthy();
      const o = await record("PAGESTATE", "findPage(tenant B) with a full-table-scan pageState", () =>
        T().findPage({ tenant: "B" }, ["tenant", "id", "secret"], { fetchSize: 3, pageState: scan.pageState })
      );
      lastEvidence().outcome = o.ok
        ? { ok: true, rows: (o.value as any).rows.map((r: any) => `${r.tenant}:${r.id}`) }
        : { ok: false, error: `${o.error.name}: ${o.error.message}` };
      if (o.ok) expect(onlyTenant((o.value as any).rows, "B")).toBe(true);
    });

    it("a pageState from another table / arbitrary bytes never yields foreign rows", async () => {
      const other = await M("big").findPage({ pk: 1 }, ["ck"], { fetchSize: 3 });
      for (const [label, ps] of [
        ["pageState from table big", other.pageState],
        ["arbitrary hex 00ff00ff", "00ff00ff"],
      ] as const) {
        const o = await record("PAGESTATE", `findPage(tenant B) with ${label}`, () =>
          T().findPage({ tenant: "B" }, ["tenant", "id", "secret"], { fetchSize: 3, pageState: ps })
        );
        lastEvidence().outcome = o.ok
          ? { ok: true, rows: (o.value as any).rows.map((r: any) => `${r.tenant}:${r.id}`) }
          : { ok: false, error: `${o.error.name}: ${String(o.error.message).slice(0, 160)}` };
        if (o.ok) expect(onlyTenant((o.value as any).rows, "B")).toBe(true);
      }
    });

    it("non-hex / non-string pageState values are rejected locally", async () => {
      await expectRejectedLocally("PAGESTATE", 'findPage with pageState "../../etc"', () =>
        T().findPage({ tenant: "B" }, [], { pageState: "../../etc" })
      );
      await expectRejectedLocally("PAGESTATE", "findPage with consistency 'ALL' (string)", () =>
        T().findPage({ tenant: "B" }, [], { consistency: "ALL" as any })
      );
    });
  });

  // ------------------------------------------------------------------ SEC-12
  it("SEC-12: UPDATE/DELETE without a column condition are rejected locally", async () => {
    await expectRejectedLocally("SEC-12", "update({v:'x'}, {})", () => M("ts_cells").update({ v: "x" }, {}));
    await expectRejectedLocally("SEC-12", "delete({})", () => M("ts_cells").delete({}));
    await expectRejectedLocally("SEC-12", "delete({$token})", () =>
      M("ts_cells").delete({ $token: { columns: ["id"], op: "$gt", value: [0] } } as any)
    );
  });

  // ------------------------------------------------------------------ 2.1.0 (cassql-tester findings)
  describe("2.1.0 fixes", () => {
    const B = () => M("bigints");

    it("3.1: a bigint outside int64 is rejected locally; both int64 bounds round-trip", async () => {
      await expectRejectedLocally("T21-3.1", "update({ bi: 2^64+5 })", () => B().update({ bi: 2n ** 64n + 5n }, { id: 91 }));
      await expectRejectedLocally("T21-3.1", "find({ bi: 2^63 })", () => B().find({ id: 91, bi: 2n ** 63n }, [], { allowFiltering: true }));
      await expectRejectedLocally("T21-3.1", "update({ lb: [2^63] })", () => B().update({ lb: [2n ** 63n] }, { id: 91 }));
      await B().update({ bi: 2n ** 63n - 1n, lb: [-(2n ** 63n)] }, { id: 91 });
      const row = await one(`SELECT bi, lb FROM ${KS}.bigints WHERE id = 91`);
      expect(String(row?.bi)).toBe(String(2n ** 63n - 1n));
      expect(String(row?.lb?.[0])).toBe(String(-(2n ** 63n)));
    });

    it("3.2: with the driver's encoding.useBigIntAsLong, native bigint binds (and reads back as bigint)", async () => {
      const bigClient = new cassandra.Client({
        contactPoints: [LIVE as string],
        localDataCenter: process.env.CASSQL_LIVE_DC ?? "datacenter1",
        encoding: { useBigIntAsLong: true },
      });
      try {
        const BM = new Model(`${KS}.bigints`, bigClient);
        await BM.insert({ id: 71, bi: 42n, lb: [1n, 2n] });
        const rows = await BM.find({ id: 71 }, ["bi", "lb"]);
        evidence.push({ id: "T21-3.2", scenario: "useBigIntAsLong insert + find", calls: [], outcome: serialize(rows) });
        expect(rows[0]?.bi).toBe(42n);
        expect(rows[0]?.lb).toEqual([1n, 2n]);
        await expect(BM.update({ bi: 2n ** 63n }, { id: 71 })).rejects.toBeInstanceOf(CassqlValidationError);
      } finally {
        await bigClient.shutdown();
      }
    });

    it("4-E: bigint inside a plain object (map<text,bigint>) binds", async () => {
      await B().update({ mb: { a: 5n } }, { id: 92 });
      await B().update({ mb: upd.add({ b: 6n }) }, { id: 92 });
      const row = await one(`SELECT mb FROM ${KS}.bigints WHERE id = 92`);
      expect(String(row?.mb?.a)).toBe("5");
      expect(String(row?.mb?.b)).toBe("6");
    });

    it("4-F: upd.add / upd.remove accept a single set element", async () => {
      await B().update({ tags: upd.add("x") }, { id: 93 });
      await B().update({ tags: upd.add(["y", "z"]) }, { id: 93 });
      await B().update({ tags: upd.remove("y") }, { id: 93 });
      const row = await one(`SELECT tags FROM ${KS}.bigints WHERE id = 93`);
      expect([...(row?.tags ?? [])].sort()).toEqual(["x", "z"]);
    });

    it("3.3: stream autoPage:false reads one page and resolves to the next pageState", async () => {
      const first: number[] = [];
      const r1 = await M("big").stream({ pk: 1 }, ["ck"], (row) => void first.push(row.ck as number), undefined, {
        fetchSize: 10,
        autoPage: false,
      });
      const second: number[] = [];
      const r2 = await M("big").stream({ pk: 1 }, ["ck"], (row) => void second.push(row.ck as number), undefined, {
        fetchSize: 10,
        autoPage: false,
        pageState: r1.pageState,
      });
      evidence.push({ id: "T21-3.3", scenario: "stream autoPage:false, two pages of 10", calls: [], outcome: { first, second, next: r2.pageState } });
      expect(first).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
      expect(second).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
      expect(typeof r2.pageState).toBe("string");
    });

    it("4-G / 4-H: stream maxRows rejects; invalid stream options are rejected locally", async () => {
      const o = await record("T21-4-G", "stream 500 rows, maxRows 25", () => M("big").stream({ pk: 1 }, ["ck"], () => {}, undefined, { maxRows: 25 }));
      expect(o.ok).toBe(false);
      if (!o.ok) expect(o.error).toBeInstanceOf(CassqlValidationError);
      await expectRejectedLocally("T21-4-G", 'stream({ readTimeout: "abc" })', () =>
        M("big").stream({ pk: 1 }, ["ck"], () => {}, undefined, { readTimeout: "abc" as any })
      );
    });

    it("4-A / 4-B: if: {} and columns: [] are rejected locally (no unconditional write / whole-row delete)", async () => {
      await expectRejectedLocally("T21-4-A", "update(..., { if: {} })", () => M("users").update({ username: "x" }, { id: 5 }, { if: {} }));
      await expectRejectedLocally("T21-4-A", "delete(..., { if: {} })", () => M("users").delete({ id: 5 }, { if: {} }));
      await expectRejectedLocally("T21-4-B", "delete(..., { columns: [] })", () => M("users").delete({ id: 5 }, { columns: [] }));
      expect((await one(`SELECT username FROM ${KS}.users WHERE id = 5`))?.username).toBe("u5");
    });

    it("4-C: insertOrThrow never overwrites an existing row", async () => {
      const o = await record("T21-4-C", "insertOrThrow({ id: 1, username: 'mallory' }) on an existing row", () =>
        M("users").insertOrThrow({ id: 1, username: "mallory" })
      );
      expect(o.ok).toBe(false);
      if (!o.ok) expect(o.error.name).toBe("CassqlNotAppliedError");
      expect((await one(`SELECT username FROM ${KS}.users WHERE id = 1`))?.username).toBe("alice");
    });

    it("batchExecute reports a conditional batch that was not applied", async () => {
      const stmt = M("users").buildUpdate({ username: "x" }, { id: 6 }, { if: { username: "not-u6" } });
      const r = await Model.batchExecute(recording(real), [stmt]);
      evidence.push({ id: "T21-batch", scenario: "conditional batch whose IF fails", calls: [], outcome: serialize(r) });
      expect(r.applied).toBe(false);
      expect((await one(`SELECT username FROM ${KS}.users WHERE id = 6`))?.username).toBe("u6");
    });

    it("3.4 / 4-J: a leading-underscore name and an undefined condition are rejected locally", async () => {
      await expectRejectedLocally("T21-3.4", 'find({ id: 1 }, ["_hidden"])', () => M("users").find({ id: 1 }, ["_hidden"]));
      await expectRejectedLocally("T21-4-J", "find({ id: undefined })", () => M("users").find({ id: undefined }));
    });
  });
});
