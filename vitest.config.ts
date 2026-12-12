import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts", "tests/security/**/*.test.ts"],
    // tests/security/live needs a running Cassandra: run it via tests/security/live/vitest.config.ts
    exclude: ["**/node_modules/**", "tests/security/live/**"],
    // Must live under `test`: at the top level vitest ignores it and the thresholds are never enforced.
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text", "html"],
      thresholds: {
        statements: 98,
        branches: 98,
        functions: 98,
        lines: 98,
      },
    },
  },
});
