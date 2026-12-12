import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Live verification against a real Cassandra. Opt-in:
//   CASSQL_LIVE=127.0.0.1:9043 npx vitest run -c tests/security/live/vitest.config.ts
// Creates (and recreates tables in) the keyspace `security` only.
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  test: {
    include: ["**/*.live.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});
