import { defineConfig } from "vitest/config";

/**
 * `pnpm test:live` — the contract suite run against real vendors/infrastructure
 * (a paired zaileys session, a reachable Postgres), needing real credentials.
 * Never runs in the default `pnpm test`. See agents/workflows/testing.md.
 */
export default defineConfig({
  test: {
    include: ["src/**/*.live.test.ts"],
  },
});
