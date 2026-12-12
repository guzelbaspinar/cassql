import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Separate config so the security suite can run without touching the root
// vitest.config.ts (whose `include` only covers test/**).
//   npx vitest run -c tests/security/vitest.config.ts
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  test: {
    include: ["**/*.test.ts"],
    // live/ needs a running Cassandra; it has its own config (live/vitest.config.ts)
    exclude: ["live/**", "**/node_modules/**"],
  },
});
