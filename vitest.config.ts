import { defineConfig } from "vitest/config";

/**
 * Default test run. Excludes anything needing a live external dependency
 * (a real Postgres, a real WhatsApp session) — those are `*.live.test.ts` and
 * run only via `pnpm test:live` (see vitest.live.config.ts).
 *
 * This split is filename-based, not a `process.env` branch inside a test file,
 * because a `process.env` read in a test file would violate "no module reads
 * process.env except config/" (agents/conventions/typescript.md) — test files
 * are modules too.
 */
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
    exclude: ["src/**/*.live.test.ts", "**/node_modules/**"],
  },
});
