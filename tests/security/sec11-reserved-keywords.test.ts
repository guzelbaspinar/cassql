/**
 * SEC-11 — The reserved-keyword list is incomplete (README claim 2 is only partially true).
 *
 * README: identifiers "must not be CQL reserved words". identifiers.ts lists 43 words; the
 * CQL reserved list (Cassandra docs, Appendix A) also contains the words below, which are
 * currently accepted and emitted bare (e.g. `SELECT null FROM t`, `WHERE with = ?`).
 * No statement-structure injection was demonstrated (an identifier is always a single
 * [A-Za-z0-9_] token), but the documented guarantee does not hold and some of these
 * tokens are literals (NULL, NaN, Infinity) rather than names.
 *
 * Conversely, KEY, TTL, TIMESTAMP, VALUES, EXISTS, FILTERING, COUNTER are *non-reserved* in
 * CQL and are legitimately used as column names; blocking them is a usability issue (noted
 * in the report, not asserted here).
 *
 * Proposed fix (patch): align RESERVED_KEYWORDS with the target Cassandra/Scylla
 * reserved list. Verify the list against the server versions you support.
 *
 * Regression tests: they failed on cassql 1.0.0 and pass since 2.0.0.
 */
import { describe, it, expect } from "vitest";
import { CassqlValidationError, buildSelectQuery } from "../../src/index";

const MISSING_RESERVED = [
  "add", "authorize", "columnfamily", "describe", "entries", "execute", "full", "infinity",
  "is", "materialized", "mbean", "mbeans", "modify", "nan", "norecursive", "null", "of", "on",
  "rename", "replace", "schema", "to", "unlogged", "unset", "use", "view", "with",
  // reserved by ScyllaDB (verified live), not by Cassandra
  "default", "cast", "ann",
];

describe("SEC-11 reserved keywords", () => {
  it.each(MISSING_RESERVED)("SEC-11a reserved word %s is rejected as an identifier", (word) => {
    expect(() => buildSelectQuery("t", {}, [word])).toThrow(CassqlValidationError);
    expect(() => buildSelectQuery("t", {}, [word.toUpperCase()])).toThrow(CassqlValidationError);
  });
});
