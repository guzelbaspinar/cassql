/**
 * SEC-01 — Operator injection through plain-value positions (NoSQL-style).
 *
 * Today, any plain object in a condition / `if` / update value is interpreted as an
 * operator object. When an app writes `{ username: req.body.username }` an attacker
 * who sends `{"$ne": ""}` turns equality into `username != ?`, `{"$in": [...]}` into a
 * multi-key match, `{"$gte": ...}` into a range delete, and `{"$remove": ...}` into a
 * collection mutation. There is no opt-out.
 *
 * Fix (2.0.0, breaking): `strict` mode, ON BY DEFAULT for the builders and Model. Any
 * operator object in conditions, `if`, and update values — and the `$token` key — throws
 * `CassqlValidationError`. Plain values and driver value types keep working. Code that builds
 * operators itself opts out with `strict: false` (per call or on the Model).
 */
import { describe, it, expect } from "vitest";
import { types } from "cassandra-driver";
import {
  Model,
  op,
  upd,
  CassqlValidationError,
  buildSelectQuery,
  buildCountQuery,
  buildUpdateQuery,
  buildDeleteQuery,
} from "../../src/index";
import { attacker, mockClient } from "./helpers";

const STRICT = { strict: true } as any;

describe("SEC-01 operator injection — strict mode", () => {
  it("SEC-01a strict select rejects {$ne}/{$gt}/{$in} where a scalar was expected", () => {
    for (const payload of ['{"$ne":""}', '{"$gt":""}', '{"$in":["a","b","c"]}', '{"$containsKey":"x"}']) {
      expect(() => buildSelectQuery("users", { username: attacker(payload) }, ["id"], STRICT)).toThrow(
        CassqlValidationError
      );
    }
    // plain values and driver value types still bind normally
    const uuid = types.Uuid.random();
    expect(buildSelectQuery("users", { username: "alice", id: uuid }, ["id"], STRICT)).toEqual({
      query: "SELECT id FROM users WHERE username = ? AND id = ?",
      params: ["alice", uuid],
    });
  });

  it("SEC-01b strict count rejects operator objects", () => {
    expect(() => buildCountQuery("users", { username: attacker('{"$gt":""}') }, STRICT)).toThrow(CassqlValidationError);
  });

  it("SEC-01c strict LWT `if` rejects {$ne} (old-password check bypass)", () => {
    // Without strict: UPDATE users SET password = ? WHERE id = ? IF password != ?
    expect(() =>
      buildUpdateQuery("users", { password: "new" }, { id: 1 }, { if: { password: attacker('{"$ne":"x"}') }, ...STRICT })
    ).toThrow(CassqlValidationError);
  });

  it("SEC-01d strict delete rejects {$in} / clustering range (mass delete)", () => {
    expect(() => buildDeleteQuery("users", { id: attacker('{"$in":[1,2,3]}') }, STRICT)).toThrow(CassqlValidationError);
    expect(() => buildDeleteQuery("messages", { user_id: 1, msg_id: attacker('{"$gte":0}') }, STRICT)).toThrow(
      CassqlValidationError
    );
  });

  it("SEC-01e strict update rejects $-operator objects in SET values ($remove/$mapSet/$raw/$inc)", () => {
    for (const payload of [
      '{"$remove":["user"]}',
      '{"$mapSet":{"key":"role","value":"admin"}}',
      '{"$raw":1}',
      '{"$inc":1}',
      '{"$append":"x"}',
    ]) {
      expect(() => buildUpdateQuery("users", { roles: attacker(payload) }, { id: 1 }, STRICT)).toThrow(
        CassqlValidationError
      );
    }
  });

  it("SEC-01f strict mode rejects an injected $token key", () => {
    const conds = attacker('{"$token":{"columns":["id"],"op":"$gt","value":[0]}}');
    expect(() => buildSelectQuery("users", conds, [], STRICT)).toThrow(CassqlValidationError);
  });

  it("SEC-01h strict is the default: no option needed, strict: false opts out", async () => {
    const evil = attacker('{"$ne":""}');
    expect(() => buildSelectQuery("users", { username: evil }, ["id"])).toThrow(CassqlValidationError);
    expect(() => buildUpdateQuery("users", { roles: attacker('{"$remove":["x"]}') }, { id: 1 })).toThrow(CassqlValidationError);
    expect(() => buildDeleteQuery("users", { id: attacker('{"$in":[1,2]}') })).toThrow(CassqlValidationError);

    const client = mockClient();
    const Users = new Model("users", client as any);
    await expect(Users.find({ username: evil })).rejects.toBeInstanceOf(CassqlValidationError);
    expect(client.execute).not.toHaveBeenCalled();

    // explicit opt-out restores operator support
    expect(buildSelectQuery("users", { age: { $gt: 18 } }, ["id"], { strict: false }).query).toBe(
      "SELECT id FROM users WHERE age > ?"
    );
    await new Model("users", client as any, undefined, { strict: false }).find({ age: { $gt: 18 } });
    await Users.find({ age: { $gt: 18 } }, [], { strict: false });
    expect(client.execute).toHaveBeenCalledTimes(2);
  });

  it("SEC-01i trusted op.* / upd.* helpers work in strict mode; their JSON look-alikes do not", async () => {
    const client = mockClient();
    const Users = new Model("users", client as any); // strict by default

    // LWT with a trusted operator written by the app, plus an attacker-controlled field
    await expect(
      Users.update({ password: "new" }, { id: attacker('{"$in":[1,2]}') }, { if: { version: op.lt(5) } })
    ).rejects.toBeInstanceOf(CassqlValidationError);
    await Users.update({ password: "new", logins: upd.inc(1) }, { id: 1 }, { if: { version: op.lt(5) } });
    expect(client.execute.mock.calls[0]?.[0]).toBe(
      "UPDATE users SET password = ?, logins = logins + ? WHERE id = ? IF version < ?"
    );

    // the exact JSON an attacker would send for the same operators is rejected
    expect(() => buildSelectQuery("users", { version: attacker('{"$lt":5}') }, [])).toThrow(CassqlValidationError);
    expect(() => buildUpdateQuery("users", { logins: attacker('{"$inc":1}') }, { id: 1 })).toThrow(CassqlValidationError);
  });

  it("SEC-01g ModelOptions.strict applies to every Model method and nothing reaches the driver", async () => {
    const client = mockClient();
    const Users = new Model("users", client as any, undefined, STRICT);
    const evil = attacker('{"$ne":""}');

    await expect(Users.findOne({ username: evil })).rejects.toBeInstanceOf(CassqlValidationError);
    await expect(Users.find({ username: evil })).rejects.toBeInstanceOf(CassqlValidationError);
    await expect(Users.count({ username: evil })).rejects.toBeInstanceOf(CassqlValidationError);
    await expect(Users.delete({ id: attacker('{"$in":[1,2]}') })).rejects.toBeInstanceOf(CassqlValidationError);
    await expect(
      Users.update({ password: "new" }, { id: 1 }, { if: { password: evil } })
    ).rejects.toBeInstanceOf(CassqlValidationError);
    await expect(Users.stream({ username: evil }, [], () => {})).rejects.toBeInstanceOf(CassqlValidationError);
    expect(() => Users.buildUpdate({ roles: attacker('{"$remove":["user"]}') }, { id: 1 })).toThrow(
      CassqlValidationError
    );
    expect(client.execute).not.toHaveBeenCalled();
    expect(client.stream).not.toHaveBeenCalled();
  });
});
